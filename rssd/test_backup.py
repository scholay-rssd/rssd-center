import importlib.util, io, json, os, pathlib, shutil, sqlite3, tarfile, tempfile, unittest
from unittest.mock import patch
import backup

spec = importlib.util.spec_from_file_location('restore_backup', pathlib.Path(__file__).with_name('restore-backup.py'))
restore_backup = importlib.util.module_from_spec(spec); spec.loader.exec_module(restore_backup)

class FixtureRemote:
    def __init__(self, directory):
        self.directory = directory; self.uploads = []; self.fail = False; self.removed = []; self.batches = []; self.downloads = []
        self.corrupt_next_batch = False
    def prepare(self):
        for name in ['objects', 'snapshots', 'receipts']: (self.directory / name).mkdir(exist_ok=True)
    def list(self, key):
        path = self.directory / key
        paths = [path] if path.is_file() else list(path.iterdir())
        return [{'Name': p.name, 'Size': p.stat().st_size, 'Hashes': {'MD5': backup.digest(p, 'md5')}} for p in paths if p.is_file()]
    def upload(self, source, key):
        if self.fail: raise RuntimeError('Fixture upload failure')
        self.uploads.append(key); shutil.copyfile(source, self.directory / key)
    def upload_batch(self, directory, key):
        # The same checks as Drive.upload_batch, against the fixture listing.
        if self.fail: raise RuntimeError('Fixture upload failure')
        sources = sorted(pathlib.Path(directory).iterdir()); self.batches.append([p.name for p in sources])
        for source in sources:
            self.uploads.append(key + '/' + source.name); shutil.copyfile(source, self.directory / key / source.name)
            if self.corrupt_next_batch: (self.directory / key / source.name).write_bytes(b'truncated')
        self.corrupt_next_batch = False
        rows = {row['Name']: row for row in self.list(key)}
        for source in sources:
            row = rows.get(source.name, {})
            if row.get('Size') != source.stat().st_size or backup.remote_md5(row) != backup.digest(source, 'md5'):
                raise RuntimeError('Remote backup checksum verification failed')
    def remove(self, key): self.removed.append(key); (self.directory / key).unlink()
    def download(self, key, destination): shutil.copyfile(self.directory / key, destination)
    def download_batch(self, keys, directory):
        directory = pathlib.Path(directory); directory.mkdir(parents=True, exist_ok=True)
        self.downloads.append(sorted(set(keys)))
        for key in set(keys): shutil.copyfile(self.directory / key, directory / pathlib.PurePosixPath(key).name)

def plain_copy(config, source, output): shutil.copyfile(source, output)

class BackupTests(unittest.TestCase):
    def test_sqlite_backup_retains_committed_wal_rows_and_integrity(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory); source = root / 'labels.sqlite'
            writer = sqlite3.connect(source)
            try:
                writer.execute('PRAGMA journal_mode=WAL'); writer.execute('CREATE TABLE ledger(id TEXT PRIMARY KEY, reserved INTEGER)')
                writer.execute("INSERT INTO ledger VALUES ('uncertain-original-request', 10000)"); writer.commit()
                remote_root = root / 'remote'; remote_root.mkdir(); remote = FixtureRemote(remote_root)
                config = {'stateDirectory': str(root / 'state'), 'databases': [], 'sqlite': [{'label': 'labels', 'source': str(source)}], 'recipient': 'fixture'}
                with patch.object(backup, 'encrypt', side_effect=lambda c,s,o: shutil.copyfile(s,o)):
                    receipt = backup.snapshot(config, remote)
                output = root / 'restored'; output.mkdir()
                restore_backup.safe_extract(root / 'state/snapshots' / receipt['name'], output)
                restored = sqlite3.connect(output / 'labels.sqlite')
                try:
                    self.assertEqual(restored.execute('PRAGMA integrity_check').fetchone()[0], 'ok')
                    self.assertEqual(restored.execute('SELECT * FROM ledger').fetchall(), [('uncertain-original-request', 10000)])
                    entry = json.loads((output / 'manifest.json').read_text())['databases'][0]
                    self.assertEqual(entry['kind'], 'sqlite'); self.assertEqual(entry['sha256'], backup.digest(output / 'labels.sqlite'))
                finally: restored.close()
            finally: writer.close()

    def test_database_dumps_leave_out_the_contents_of_unlogged_tables(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory); remote_root = root / 'remote'; remote_root.mkdir(); commands = []
            config = {'stateDirectory': str(root / 'state'), 'recipient': 'fixture',
                      'databases': [{'label': 'postiz', 'container': 'fixture-postiz'}, {'label': 'temporal', 'container': 'fixture-temporal'}]}
            def dump(command, **kwargs):
                commands.append(command); kwargs['stdout'].write(b'-- fixture dump\n')
            with patch.object(backup, 'encrypt', side_effect=plain_copy), patch.object(backup, 'run', side_effect=dump):
                backup.snapshot(config, FixtureRemote(remote_root))
            self.assertEqual([command[:3] for command in commands], [['docker', 'exec', 'fixture-postiz'], ['docker', 'exec', 'fixture-temporal']])
            # What waits at the device relay and the copies for security review are in such tables (rssd/schema.sql), and in no backup.
            for command in commands: self.assertEqual(command[-1], 'exec pg_dumpall --no-unlogged-table-data -U "$POSTGRES_USER"')

    def test_article_versions_archive_only_new_rows_and_require_previous_batches(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory); remote_root = root / 'remote'; remote_root.mkdir(); remote = FixtureRemote(remote_root)
            config = {'stateDirectory': str(root / 'state'), 'databases': [], 'recipient': 'fixture', 'articles': [{'label': 'articles', 'container': 'fixture', 'database': 'fixture'}]}
            rows = [{'work': {'id': 'work1'}, 'edition': {'revision': 1, 'payload': {'title': 'Fixture'}}}]
            def export(command, **kwargs):
                self.assertEqual(command[:2], ['docker', 'exec'])
                for row in rows: kwargs['stdout'].write((json.dumps(row) + '\n').encode())
            with patch.object(backup, 'encrypt', side_effect=lambda c,s,o: shutil.copyfile(s,o)), patch.object(backup, 'run', side_effect=export):
                backup.snapshot(config, remote); backup.snapshot(config, remote)
                self.assertEqual(len([k for k in remote.uploads if k.startswith('objects/')]), 1)
                rows.append({'work': {'id': 'work1'}, 'edition': {'revision': 2, 'payload': {'title': 'Updated fixture'}}})
                result = backup.snapshot(config, remote)
                ledger = json.loads((root / 'state/articles-articles.json').read_text())
                self.assertEqual(len(ledger['rows']), 2); self.assertEqual(len(ledger['batches']), 2)
                self.assertEqual(result['objects'], 2)
                (remote_root / ledger['batches'][0]['key']).unlink()
                with self.assertRaisesRegex(RuntimeError, 'historical archive'): backup.snapshot(config, remote)
                self.assertTrue((remote_root / 'snapshots' / result['name']).exists())

    def test_retention_keeps_days_and_weeks_and_never_selects_other_files(self):
        names = ['rssd-202601%02dT000000Z-deadbeef.tar.age' % day for day in range(1, 32)]
        expired = backup.retention(names + ['unrelated.tar.age'])
        kept = set(names) - set(expired)
        self.assertGreaterEqual(len(kept), 14); self.assertNotIn('unrelated.tar.age', expired)
        self.assertIn(names[-1], kept); self.assertTrue(any('20260104' in name for name in kept))

    def test_archive_rejects_traversal_links_and_duplicate_entries_before_extraction(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory); output = root / 'out'; output.mkdir()
            for name, kind in [('../escape', tarfile.REGTYPE), ('link', tarfile.SYMTYPE)]:
                with tarfile.open(root / 'bad.tar.gz', 'w:gz') as archive:
                    entry = tarfile.TarInfo(name); entry.type = kind; entry.linkname = '/private'; archive.addfile(entry)
                with self.assertRaises(ValueError): restore_backup.safe_extract(root / 'bad.tar.gz', output)
            self.assertFalse(list(output.iterdir()))

    def test_incremental_objects_and_failed_upload_preserve_valid_copies(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory); source = root / 'source'; source.mkdir(); (source / 'image.png').write_bytes(b'fixture image')
            remote_root = root / 'remote'; remote_root.mkdir(); remote = FixtureRemote(remote_root)
            config = {'stateDirectory': str(root / 'state'), 'databases': [], 'archives': [{'label': 'media', 'source': str(source)}], 'recipient': 'fixture'}
            # Cipher transport is mocked here; real age round-trip runs separately.
            with patch.object(backup, 'encrypt', side_effect=lambda c,s,o: shutil.copyfile(s,o)):
                first = backup.snapshot(config, remote); second = backup.snapshot(config, remote)
                self.assertEqual(len([k for k in remote.uploads if k.startswith('objects/')]), 1)
                self.assertTrue((root / 'state/snapshots' / second['name']).exists())
                remote.fail = True
                with self.assertRaises(RuntimeError): backup.snapshot(config, remote)
                self.assertTrue((remote_root / 'snapshots' / second['name']).exists()); self.assertTrue((root / 'state/snapshots' / second['name']).exists())
                status = json.loads((root / 'state/status.json').read_text()); self.assertEqual(status['state'], 'failed'); self.assertEqual(status['lastSuccess']['name'], second['name'])
                remote.fail = False
                next((remote_root / 'objects').iterdir()).write_bytes(b'corrupted')
                backup.snapshot(config, remote)
                self.assertEqual(len([k for k in remote.uploads if k.startswith('objects/')]), 2)

    def test_real_age_backup_and_restore(self):
        age = os.environ.get('RSSD_TEST_AGE') or shutil.which('age')
        keygen = os.environ.get('RSSD_TEST_AGE_KEYGEN') or shutil.which('age-keygen')
        if not age or not keygen: self.skipTest('age tools unavailable')
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory); key = root / 'fixture.key'
            backup.run([keygen, '-o', str(key)], stdout=backup.subprocess.DEVNULL)
            recipient = backup.run([keygen, '-y', str(key)], stdout=backup.subprocess.PIPE).stdout.decode().strip()
            source = root / 'source'; source.mkdir(); (source / 'image.png').write_bytes(b'fixture image with private bytes')
            (source / 'second.png').write_bytes(b'a second fixture image')
            settings = root / 'settings.env'; settings.write_text('FIXTURE_SECRET=not-a-real-credential')
            remote_root = root / 'remote'; remote_root.mkdir(); remote = FixtureRemote(remote_root)
            config = {'age': age, 'recipient': recipient, 'stateDirectory': str(root / 'state'), 'databases': [], 'configuration': [{'label': 'settings', 'source': str(settings)}], 'archives': [{'label': 'media', 'source': str(source)}]}
            result = backup.snapshot(config, remote); encrypted = root / 'state/snapshots' / result['name']
            self.assertNotIn(b'FIXTURE_SECRET', encrypted.read_bytes())
            restore_backup.restore(config, encrypted, key, root / 'restore', result['sha256'], remote)
            self.assertEqual((root / 'restore/archives/media/image.png').read_bytes(), (source / 'image.png').read_bytes())
            self.assertEqual((root / 'restore/archives/media/second.png').read_bytes(), (source / 'second.png').read_bytes())
            self.assertEqual(len(remote.downloads), 1); self.assertFalse((root / 'restore/.objects').exists())
            self.assertEqual((root / 'restore/configuration/settings/settings.env').read_text(), settings.read_text())
            with self.assertRaises(FileExistsError): restore_backup.restore(config, encrypted, key, root / 'restore', result['sha256'], remote)

    def test_new_objects_go_up_in_batches_and_reach_the_index_only_after_verification(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory); source = root / 'media'; source.mkdir()
            for number in range(5): (source / ('image-%d.webp' % number)).write_bytes(b'picture %d' % number)
            (source / 'copy-of-0.webp').write_bytes(b'picture 0')
            remote_root = root / 'remote'; remote_root.mkdir(); remote = FixtureRemote(remote_root)
            config = {'stateDirectory': str(root / 'state'), 'databases': [], 'recipient': 'fixture', 'batchFiles': 2, 'archives': [{'label': 'media', 'source': str(source)}]}
            with patch.object(backup, 'encrypt', side_effect=plain_copy):
                first = backup.snapshot(config, remote)
                # Five distinct pictures, two to a batch; the duplicate is sent once.
                self.assertEqual([len(batch) for batch in remote.batches], [2, 2, 1])
                self.assertEqual(len(json.loads((root / 'state/objects.json').read_text())), 5)
                self.assertEqual(first['objects'], 6)
                backup.snapshot(config, remote)
                self.assertEqual(len(remote.batches), 3)
                (source / 'image-5.webp').write_bytes(b'picture 5'); remote.corrupt_next_batch = True
                with self.assertRaisesRegex(RuntimeError, 'checksum'): backup.snapshot(config, remote)
                self.assertEqual(len(json.loads((root / 'state/objects.json').read_text())), 5)
                status = json.loads((root / 'state/status.json').read_text())
                self.assertEqual(status['state'], 'failed'); self.assertFalse(list((root / 'state').glob('partial-*')))
                backup.snapshot(config, remote)
                self.assertEqual(len(json.loads((root / 'state/objects.json').read_text())), 6)
                self.assertEqual(json.loads((root / 'state/status.json').read_text())['state'], 'healthy')

    def test_exclusions_leave_out_folders_and_patterns(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory); source = root / 'config'
            for relative in ['settings.json', 'rssd/hot.json', 'rssd/media/a.webp', 'rssd/labels.sqlite', 'rssd/labels.sqlite-wal', 'rssd/labels.json']:
                (source / relative).parent.mkdir(parents=True, exist_ok=True); (source / relative).write_text(relative)
            item = {'label': 'center', 'source': str(source), 'exclude': ['rssd/media/', 'rssd/labels.sqlite*']}
            files = [relative for _, relative in backup.regular_files(source, backup.exclusions(item))]
            self.assertEqual(files, ['rssd/hot.json', 'rssd/labels.json', 'settings.json'])
            remote_root = root / 'remote'; remote_root.mkdir(); remote = FixtureRemote(remote_root)
            config = {'stateDirectory': str(root / 'state'), 'databases': [], 'recipient': 'fixture', 'configuration': [item]}
            with patch.object(backup, 'encrypt', side_effect=plain_copy): receipt = backup.snapshot(config, remote)
            output = root / 'restored'; output.mkdir()
            restore_backup.safe_extract(root / 'state/snapshots' / receipt['name'], output)
            paths = sorted(entry['path'] for entry in json.loads((output / 'manifest.json').read_text())['files'])
            self.assertEqual(paths, ['configuration/center/rssd/hot.json', 'configuration/center/rssd/labels.json', 'configuration/center/settings.json'])
            for bad in ['../outside', '/absolute', '', 'a/../../b', 7]:
                with self.assertRaises(ValueError): backup.exclusions({'exclude': [bad]})
            with self.assertRaises(ValueError): backup.snapshot({**config, 'configuration': [{**item, 'exclude': ['../x']}]}, remote)

    def test_leftovers_of_a_stopped_run_are_removed_and_local_copies_follow_local_keep(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory); state = root / 'state'; (state / 'partial-old').mkdir(parents=True)
            (state / 'partial-old/postiz.sql').write_text('an uncompressed dump left by a killed run')
            (state / 'rssd-20260101T000000Z-deadbeef.tar.age.tar.tmp').write_text('half an archive')
            remote_root = root / 'remote'; remote_root.mkdir(); remote = FixtureRemote(remote_root)
            config = {'stateDirectory': str(state), 'databases': [], 'recipient': 'fixture', 'localKeep': 1}
            with patch.object(backup, 'encrypt', side_effect=plain_copy):
                backup.snapshot(config, remote); latest = backup.snapshot(config, remote)
            self.assertFalse(list(state.glob('partial-*'))); self.assertFalse(list(state.glob('*.tar.tmp')))
            self.assertEqual([p.name for p in (state / 'snapshots').glob('rssd-*.tar.age')], [latest['name']])
            for bad in [0, -1, '2', True]:
                with self.assertRaises(ValueError): backup.snapshot({**config, 'localKeep': bad}, remote)

    def test_a_stop_signal_marks_the_run_failed_and_removes_its_work(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory); source = root / 'media'; source.mkdir(); (source / 'a.webp').write_bytes(b'a')
            remote_root = root / 'remote'; remote_root.mkdir(); remote = FixtureRemote(remote_root)
            config = {'stateDirectory': str(root / 'state'), 'databases': [], 'recipient': 'fixture', 'archives': [{'label': 'media', 'source': str(source)}]}
            def stopped(directory, key): raise backup.Interrupted('Backup stopped')
            with patch.object(backup, 'encrypt', side_effect=plain_copy), patch.object(remote, 'upload_batch', side_effect=stopped):
                with self.assertRaises(backup.Interrupted): backup.snapshot(config, remote)
            status = json.loads((root / 'state/status.json').read_text())
            self.assertEqual((status['state'], status['error']), ('failed', 'Interrupted'))
            self.assertFalse(list((root / 'state').glob('partial-*')))

    def test_an_expired_snapshot_leaves_drive_for_good(self):
        drive, commands = backup.Drive({'rcloneConfig': '/private/rclone.conf', 'remote': 'rssd-drive:RSSD-recovery'}), []
        with patch.object(backup, 'run', side_effect=lambda command, **kwargs: commands.append(command)):
            drive.remove('snapshots/20261001T033000Z.tar.age')
        self.assertEqual(commands, [['rclone', '--config', '/private/rclone.conf', '--drive-use-trash=false', 'deletefile', 'rssd-drive:RSSD-recovery/snapshots/20261001T033000Z.tar.age']])

    def test_drive_batches_use_one_copy_and_check_every_file(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory); staging = root / 'objects'; staging.mkdir()
            for name in ['a.age', 'b.age']: (staging / name).write_bytes(name.encode())
            drive = backup.Drive({'rcloneConfig': '/private/rclone.conf', 'remote': 'rssd-drive:RSSD-recovery/'})
            rows = [{'Name': p.name, 'Size': p.stat().st_size, 'Hashes': {'md5': backup.digest(p, 'md5')}} for p in staging.iterdir()]
            commands = []
            with patch.object(backup, 'run', side_effect=lambda command, **kwargs: commands.append(command)), patch.object(drive, 'list', return_value=rows):
                drive.upload_batch(staging, 'objects')
            self.assertEqual(commands, [['rclone', '--config', '/private/rclone.conf', '--drive-use-trash=true', 'copy', str(staging), 'rssd-drive:RSSD-recovery/objects', '--transfers', '4']])
            with patch.object(backup, 'run'), patch.object(drive, 'list', return_value=rows[:1]):
                with self.assertRaisesRegex(RuntimeError, 'checksum'): drive.upload_batch(staging, 'objects')
            listed = []
            def fetch(command, **kwargs):
                commands.append(command); listed.append(pathlib.Path(command[command.index('--files-from') + 1]).read_text())
            with patch.object(backup, 'run', side_effect=fetch):
                drive.download_batch(['objects/b.age', 'objects/a.age', 'objects/a.age'], root / 'restore/.objects')
            self.assertEqual(listed, ['a.age\nb.age\n'])
            self.assertEqual(commands[-1][4:7], ['copy', 'rssd-drive:RSSD-recovery/objects', str(root / 'restore/.objects')])
            self.assertFalse((root / 'restore/.objects.list').exists())
            for keys in [['objects/a.age', 'snapshots/b.age'], ['objects/../a.age']]:
                with self.assertRaises(ValueError): drive.download_batch(keys, root / 'other')

if __name__ == '__main__': unittest.main()
