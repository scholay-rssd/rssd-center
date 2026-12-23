#!/usr/bin/env python3
"""Encrypted, verified backups. Only this program's completed snapshots expire.

Requires Python 3.11+, age, rclone and Docker. Credentials stay in the private
configuration files; subprocess output never includes configuration or tokens.
"""
import argparse, contextlib, datetime as dt, fnmatch, hashlib, json, os, pathlib, re
import shutil, signal, sqlite3, subprocess, tarfile, tempfile, uuid

STAMP = re.compile(r'^rssd-(\d{8}T\d{6}Z)-([a-f0-9]{8})\.tar\.age$')
# New archive objects are encrypted into a staging folder and sent to the remote
# together, one rclone call and one listing per batch instead of two per file.
BATCH_BYTES = 256 * 1024 * 1024
BATCH_FILES = 1000

class Interrupted(Exception):
    """Raised by SIGTERM (a systemd timeout or stop) so cleanup and status still run."""
ARTICLE_QUERY = '''SELECT jsonb_build_object('work',to_jsonb(w),'edition',to_jsonb(e))::text
FROM rssd_editions e JOIN rssd_works w ON w."orgId"=e."orgId" AND w.id=e."workId"
ORDER BY e."orgId",e."workId",e.locale,e.revision'''

def digest(path, algorithm='sha256'):
    h = hashlib.new(algorithm)
    with open(path, 'rb') as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b''): h.update(chunk)
    return h.hexdigest()

def remote_md5(row):
    return next((str(value).lower() for name, value in row.get('Hashes', {}).items() if name.lower() == 'md5'), '')

def write_json(path, value):
    path = pathlib.Path(path); path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    temp = path.with_name(path.name + '.' + uuid.uuid4().hex + '.tmp')
    with open(temp, 'x', encoding='utf-8') as stream:
        os.chmod(temp, 0o600); json.dump(value, stream, ensure_ascii=False); stream.flush(); os.fsync(stream.fileno())
    os.replace(temp, path)

def owned_child(root, path):
    root, path = pathlib.Path(root).resolve(), pathlib.Path(path)
    if path.is_symlink() or not path.resolve().is_relative_to(root) or path.resolve() == root:
        raise ValueError('Backup path is outside its private directory')
    return path

def retention(names, daily=14, weekly=8):
    """Keep the newest snapshot of each recent represented UTC day/week."""
    records = []
    for name in names:
        match = STAMP.fullmatch(name)
        if match:
            date = dt.datetime.strptime(match[1], '%Y%m%dT%H%M%SZ')
            records.append((date, name))
    records.sort(reverse=True)
    days, weeks, keep = {}, {}, set()
    for date, name in records:
        days.setdefault(date.date(), name); weeks.setdefault(date.isocalendar()[:2], name)
    keep.update(list(days.values())[:daily]); keep.update(list(weeks.values())[:weekly])
    return [name for _, name in records if name not in keep]

def run(command, **kwargs):
    result = subprocess.run(command, stderr=subprocess.PIPE, **kwargs)
    if result.returncode: raise RuntimeError('Backup command failed: ' + pathlib.Path(command[0]).name)
    return result

class Drive:
    def __init__(self, config): self.config = config
    def command(self, *args, trash=True):
        return [self.config.get('rclone', 'rclone'), '--config', self.config['rcloneConfig'], '--drive-use-trash=' + ('true' if trash else 'false'), *args]
    def path(self, key):
        if key.startswith('/') or '..' in pathlib.PurePosixPath(key).parts: raise ValueError('Invalid remote key')
        return self.config['remote'].rstrip('/') + '/' + key
    def list(self, key):
        raw = run(self.command('lsjson', self.path(key), '--files-only', '--hash'), stdout=subprocess.PIPE).stdout
        return json.loads(raw)
    def prepare(self):
        for key in ['objects', 'snapshots', 'receipts']:
            run(self.command('mkdir', self.path(key)), stdout=subprocess.DEVNULL)
    def upload(self, source, key):
        run(self.command('copyto', str(source), self.path(key)), stdout=subprocess.DEVNULL)
        # Drive reports the checksum of the stored ciphertext, not a cached source.
        rows = self.list(key)
        if isinstance(rows, dict): rows = [rows]
        expected = digest(source, 'md5')
        if len(rows) != 1 or rows[0].get('Size') != source.stat().st_size or remote_md5(rows[0]) != expected:
            raise RuntimeError('Remote backup checksum verification failed')
    def upload_batch(self, directory, key):
        """Copy every file of a flat folder into one remote folder, then check each from one listing."""
        sources = sorted(pathlib.Path(directory).iterdir())
        if not sources: return
        run(self.command('copy', str(directory), self.path(key), '--transfers', '4'), stdout=subprocess.DEVNULL)
        rows = {row['Name']: row for row in self.list(key)}
        for source in sources:
            row = rows.get(source.name, {})
            if row.get('Size') != source.stat().st_size or remote_md5(row) != digest(source, 'md5'):
                raise RuntimeError('Remote backup checksum verification failed')
    # For good: Drive's trash would hold an expired snapshot another 30 days, past the eight weeks that the sites'
    # notices and SITE-SERVICES.md give as the longest deleted data stays in a backup.
    def remove(self, key): run(self.command('deletefile', self.path(key), trash=False), stdout=subprocess.DEVNULL)
    def download(self, key, destination):
        run(self.command('copyto', self.path(key), str(destination)), stdout=subprocess.DEVNULL)
    def download_batch(self, keys, directory):
        """Fetch objects that share one remote folder in a single rclone call."""
        keys = sorted(set(keys))
        if not keys: return
        folders = {str(pathlib.PurePosixPath(key).parent) for key in keys}
        if len(folders) != 1: raise ValueError('Batch keys must share one remote folder')
        folder = folders.pop(); names = [pathlib.PurePosixPath(key).name for key in keys]
        self.path(folder); [self.path(key) for key in keys]
        directory = pathlib.Path(directory); directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        listing = directory.parent / (directory.name + '.list')
        listing.write_text(''.join(name + '\n' for name in names), encoding='utf-8')
        try: run(self.command('copy', self.path(folder), str(directory), '--files-from', str(listing), '--transfers', '4'), stdout=subprocess.DEVNULL)
        finally: listing.unlink(missing_ok=True)

def encrypt(config, source, output):
    run([config.get('age', 'age'), '-r', config['recipient'], '-o', str(output), str(source)], stdout=subprocess.DEVNULL)
    os.chmod(output, 0o600)

def exclusions(item):
    """Relative paths or glob patterns an input leaves out, such as a folder archived by another entry."""
    patterns = item.get('exclude', [])
    if not isinstance(patterns, list): raise ValueError('Backup exclusions must be a list')
    for pattern in patterns:
        if not isinstance(pattern, str) or not pattern.strip('/') or pattern.startswith('/') or '..' in pathlib.PurePosixPath(pattern).parts:
            raise ValueError('Invalid backup exclusion')
    return [pattern.strip('/') for pattern in patterns]

def excluded(relative, patterns):
    return any(fnmatch.fnmatchcase(relative, pattern) or relative.startswith(pattern + '/') for pattern in patterns)

def regular_files(source, exclude=()):
    source = pathlib.Path(source)
    if source.is_symlink(): raise ValueError('Backup input cannot be a symlink')
    if source.is_file(): return [(source, source.name)]
    if not source.is_dir(): raise ValueError('Required backup input is missing')
    result = []
    for base, directories, files in os.walk(source, followlinks=False):
        relative_base = pathlib.Path(base).relative_to(source).as_posix()
        relative = lambda name: name if relative_base == '.' else relative_base + '/' + name
        directories[:] = [name for name in directories if not excluded(relative(name), exclude)]
        files = [name for name in files if not excluded(relative(name), exclude)]
        for name in directories + files:
            path = pathlib.Path(base) / name
            if path.is_symlink(): raise ValueError('Backup input contains a symlink')
        for name in files:
            path = pathlib.Path(base) / name
            if not path.is_file(): raise ValueError('Backup input must be a regular file')
            result.append((path, path.relative_to(source).as_posix()))
    return sorted(result)

def clear_leftovers(state):
    """Remove what an earlier run left when it was killed. Callers hold the backup lock."""
    for path in list(state.glob('partial-*')) + list(state.glob('*.tar.tmp')):
        path = owned_child(state, path)
        if path.is_dir(): shutil.rmtree(path)
        else: path.unlink(missing_ok=True)

def positive(config, key, default):
    value = config.get(key, default)
    if not isinstance(value, int) or isinstance(value, bool) or value < 1: raise ValueError('Backup setting ' + key + ' must be a positive integer')
    return value

def snapshot(config, remote=None):
    state = pathlib.Path(config['stateDirectory']).resolve(); state.mkdir(parents=True, exist_ok=True, mode=0o700)
    for item in config.get('configuration', []) + config.get('archives', []):
        source = pathlib.Path(item['source']).resolve()
        if state.is_relative_to(source): raise ValueError('Backup state cannot be inside a source directory')
        exclusions(item)
    # Local copies only speed up a restore; the host's own daily backup may already keep several.
    local_keep = positive(config, 'localKeep', 3)
    batch_bytes, batch_files = positive(config, 'batchBytes', BATCH_BYTES), positive(config, 'batchFiles', BATCH_FILES)
    clear_leftovers(state)
    local = state / 'snapshots'; local.mkdir(exist_ok=True, mode=0o700)
    index_file, status_file = state / 'objects.json', state / 'status.json'
    index = json.loads(index_file.read_text()) if index_file.exists() else {}
    previous = json.loads(status_file.read_text()) if status_file.exists() else {}
    remote = remote or Drive(config)
    labels = [item['label'] for item in config.get('archives', []) + config.get('articles', [])]
    if len(labels) != len(set(labels)): raise ValueError('Archive labels must be unique')
    stamp = dt.datetime.now(dt.timezone.utc).strftime('%Y%m%dT%H%M%SZ')
    name = 'rssd-' + stamp + '-' + uuid.uuid4().hex[:8] + '.tar.age'
    tar_path = state / (name + '.tar.tmp')
    write_json(status_file, {**previous, 'state': 'running', 'startedAt': dt.datetime.now(dt.timezone.utc).isoformat()})
    try:
        remote.prepare()
        remote_objects = {row['Name']: row for row in remote.list('objects')}
        with tempfile.TemporaryDirectory(prefix='partial-', dir=state) as temporary:
            work = pathlib.Path(temporary); os.chmod(work, 0o700)
            manifest = {'version': 1, 'createdAt': dt.datetime.now(dt.timezone.utc).isoformat(), 'databases': [], 'files': [], 'objects': []}
            # pg_dumpall includes database definitions and Postiz/Temporal roles. The contents of unlogged tables
            # stay out: the device relay keeps the envelopes that wait for a device in one (SITE-SERVICES.md).
            for database in config['databases']:
                label = database['label']
                if not re.fullmatch(r'[a-z][a-z0-9-]{0,60}', label): raise ValueError('Invalid database label')
                output = work / (label + '.sql')
                with open(output, 'xb') as stream:
                    os.chmod(output, 0o600)
                    run(['docker', 'exec', database['container'], 'sh', '-c', 'exec pg_dumpall --no-unlogged-table-data -U "$POSTGRES_USER"'], stdout=stream)
                manifest['databases'].append({'path': output.name, 'sha256': digest(output)})
            # The legacy labels budget remains an independent SQLite ledger.
            # Online backup includes committed WAL data without copying live files.
            for database in config.get('sqlite', []):
                label = database['label']; source = pathlib.Path(database['source'])
                if not re.fullmatch(r'[a-z][a-z0-9-]{0,60}', label) or not source.is_file() or source.is_symlink():
                    raise ValueError('Invalid SQLite backup source')
                output = work / (label + '.sqlite')
                if output.exists(): raise ValueError('Duplicate SQLite backup label')
                with contextlib.closing(sqlite3.connect(source.resolve().as_uri() + '?mode=ro', uri=True)) as reader, contextlib.closing(sqlite3.connect(output)) as writer:
                    os.chmod(output, 0o600); reader.backup(writer)
                    if writer.execute('PRAGMA integrity_check').fetchone()[0] != 'ok': raise ValueError('SQLite backup integrity failed')
                manifest['databases'].append({'path': output.name, 'sha256': digest(output), 'kind': 'sqlite'})
            # Small private configuration files go inside every recovery package.
            for item in config.get('configuration', []):
                label = item['label']
                if not re.fullmatch(r'[a-z][a-z0-9-]{0,60}', label): raise ValueError('Invalid configuration label')
                for source, relative in regular_files(item['source'], exclusions(item)):
                    destination = work / 'configuration' / label / relative
                    destination.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
                    shutil.copyfile(source, destination); os.chmod(destination, 0o600)
                    manifest['files'].append({'path': destination.relative_to(work).as_posix(), 'sha256': digest(destination), 'mode': source.stat().st_mode & 0o777})
            # Immutable media and article exports are uploaded once by content hash.
            archives = list(config.get('archives', [])); article_updates = []
            for source in config.get('articles', []):
                label = source['label']
                if not re.fullmatch(r'[a-z][a-z0-9-]{0,60}', label): raise ValueError('Invalid article archive label')
                ledger_path = state / ('articles-' + label + '.json')
                ledger = json.loads(ledger_path.read_text()) if ledger_path.exists() else {'rows': [], 'batches': []}
                known = set(ledger['rows']); added = []; export = work / ('export-' + label + '.jsonl'); delta = work / ('delta-' + label + '.jsonl')
                with open(export, 'xb') as stream:
                    run(['docker', 'exec', source['container'], 'sh', '-c', 'exec psql -X -A -t -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$1" -c "$2"', 'sh', source['database'], ARTICLE_QUERY], stdout=stream)
                with open(export, encoding='utf-8') as stream, open(delta, 'xb') as changed:
                    for line in stream:
                        value = json.loads(line); edition = value['edition']
                        # Work updatedAt is mutable; the edition identity and payload are immutable.
                        row_hash = hashlib.sha256(json.dumps(edition, sort_keys=True, separators=(',', ':')).encode()).hexdigest()
                        if row_hash not in known:
                            changed.write(line.encode()); known.add(row_hash); added.append(row_hash)
                export.unlink()
                manifest['objects'].extend(ledger['batches'])
                if added:
                    archives.append({'label': label, 'source': str(delta), 'articleBatch': True})
                    article_updates.append((ledger_path, ledger, added, label, delta.name))
                else: delta.unlink()
            staging = work / 'objects'; staging.mkdir(mode=0o700); staged = {}
            def flush():
                # The index records an object only after the remote listing confirmed it.
                if not staged: return
                remote.upload_batch(staging, 'objects')
                for sha, entry in staged.items():
                    index[sha] = entry
                    remote_objects[entry['key'].split('/')[-1]] = {'Hashes': {'md5': entry['md5']}, 'Size': entry['bytes']}
                write_json(index_file, index)
                for path in staging.iterdir(): path.unlink()
                staged.clear()
            for item in archives:
                label = item['label']
                if not re.fullmatch(r'[a-z][a-z0-9-]{0,60}', label): raise ValueError('Invalid archive label')
                for source, relative in regular_files(item['source'], exclusions(item)):
                    sha = digest(source)
                    entry = staged.get(sha) or index.get(sha, {})
                    stored = remote_objects.get(entry.get('key', '').split('/')[-1], {})
                    if sha not in staged and (not entry.get('md5') or remote_md5(stored) != entry['md5'] or stored.get('Size') != entry.get('bytes')):
                        # Copy and hash the actual encrypted input; reject concurrent mutation.
                        stable = work / 'object-source'; shutil.copyfile(source, stable); os.chmod(stable, 0o600)
                        if digest(stable) != sha: raise RuntimeError('Archive changed during backup; retry after the write completes')
                        encrypted = work / 'object.age'; encrypt(config, stable, encrypted)
                        encrypted_hash = digest(encrypted)
                        key = 'objects/' + sha + '-' + encrypted_hash + '.age'
                        entry = {'key': key, 'sha256': encrypted_hash, 'md5': digest(encrypted, 'md5'), 'bytes': encrypted.stat().st_size}
                        os.replace(encrypted, staging / key.split('/')[-1]); stable.unlink()
                        staged[sha] = entry
                        if len(staged) >= batch_files or sum(value['bytes'] for value in staged.values()) >= batch_bytes: flush()
                    archive_path = (stamp + '-' + name.split('-')[-1].removesuffix('.tar.age') + '.jsonl') if item.get('articleBatch') else relative
                    manifest['objects'].append({'label': label, 'path': archive_path, 'plaintextSha256': sha, **entry})
                if item.get('articleBatch'): pathlib.Path(item['source']).unlink()
            flush(); staging.rmdir()
            for ledger_path, ledger, added, label, _ in article_updates:
                batch = [entry for entry in manifest['objects'] if entry['label'] == label and entry not in ledger['batches']]
                write_json(ledger_path, {'rows': ledger['rows'] + added, 'batches': ledger['batches'] + batch})
            for entry in manifest['objects']:
                stored = remote_objects.get(entry['key'].split('/')[-1], {})
                if stored.get('Size') != entry['bytes'] or remote_md5(stored) != entry['md5']:
                    raise RuntimeError('A required historical archive is missing or corrupted remotely')
            write_json(work / 'manifest.json', manifest)
            # The archive excludes the output itself and private in-progress state.
            with tarfile.open(tar_path, 'w:gz') as archive:
                for path in sorted(work.iterdir()): archive.add(path, arcname=path.name, recursive=True)
            os.chmod(tar_path, 0o600)
            encrypted = local / name
            try: encrypt(config, tar_path, encrypted)
            finally: tar_path.unlink(missing_ok=True)
            remote.upload(encrypted, 'snapshots/' + name)
            receipt = {'version': 1, 'name': name, 'sha256': digest(encrypted), 'bytes': encrypted.stat().st_size, 'verifiedAt': dt.datetime.now(dt.timezone.utc).isoformat(), 'objects': len(manifest['objects'])}
            write_json(local / (name + '.json'), receipt)
            remote.upload(local / (name + '.json'), 'receipts/' + name + '.json')
        # Retention is reached only after both ciphertext and receipt are verified.
        # A failed upload never removes the most recent valid local/remote copy.
        available = {row['Name'] for row in remote.list('snapshots') if STAMP.fullmatch(row['Name'])}
        receipts = {row['Name'].removesuffix('.json') for row in remote.list('receipts') if row['Name'].endswith('.json')}
        if name not in available & receipts: raise RuntimeError('Completed remote snapshot is missing')
        for expired in retention(available & receipts):
            if expired == name: continue
            remote.remove('snapshots/' + expired); remote.remove('receipts/' + expired + '.json')
        completed = sorted((p for p in local.glob('rssd-*.tar.age') if STAMP.fullmatch(p.name) and p.with_name(p.name + '.json').exists()), key=lambda p: json.loads(p.with_name(p.name + '.json').read_text())['verifiedAt'], reverse=True)
        for expired in completed[local_keep:]:
            owned_child(local, expired).unlink(); owned_child(local, expired.with_name(expired.name + '.json')).unlink()
        write_json(status_file, {'state': 'healthy', 'lastSuccess': receipt, 'finishedAt': receipt['verifiedAt']})
        return receipt
    except Exception as error:
        current = json.loads(status_file.read_text())
        write_json(status_file, {**current, 'state': 'failed', 'error': type(error).__name__, 'finishedAt': dt.datetime.now(dt.timezone.utc).isoformat()})
        raise
    finally:
        tar_path.unlink(missing_ok=True)

def main():
    parser = argparse.ArgumentParser(); parser.add_argument('--config', required=True); args = parser.parse_args()
    config_path = pathlib.Path(args.config)
    if os.name == 'posix' and config_path.stat().st_mode & 0o077: raise ValueError('Backup configuration must be private (0600)')
    config = json.loads(config_path.read_text()); state = pathlib.Path(config['stateDirectory']); state.mkdir(parents=True, exist_ok=True, mode=0o700)
    import fcntl
    with open(state / 'backup.lock', 'w') as lock:
        try: fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError: return
        # Python's default SIGTERM exit skips cleanup: the uncompressed dumps would stay
        # on disk and the status would read "running". Raising lets both run.
        def stop(signum, frame): raise Interrupted('Backup stopped')
        signal.signal(signal.SIGTERM, stop)
        print(json.dumps(snapshot(config)))

if __name__ == '__main__': main()
