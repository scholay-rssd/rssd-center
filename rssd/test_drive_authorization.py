import configparser, importlib.util, json, os, pathlib, tempfile, unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('authorize_drive', pathlib.Path(__file__).with_name('authorize-drive.py'))
module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)

class AuthorizationTests(unittest.TestCase):
    def test_config_keeps_plain_secret_privately_and_only_drive_file_is_requested(self):
        with tempfile.TemporaryDirectory() as directory:
            root=pathlib.Path(directory); client=root/'client.json'; config=root/'private/rclone.conf'
            client.write_text(json.dumps({'installed':{'client_id':'test.apps.googleusercontent.com','client_secret':'synthetic-secret'}}))
            with patch.object(module,'protect_directory',side_effect=lambda p:p.mkdir()), patch.object(module.subprocess,'run') as run:
                module.prepare(client,config)
            # No process sees the secret, and rclone gets it unobscured: it sends drive client secrets as written.
            run.assert_not_called()
            saved=configparser.ConfigParser(interpolation=None); saved.read(config)
            self.assertEqual(dict(saved['rssd-drive']),{'type':'drive','client_id':'test.apps.googleusercontent.com','client_secret':'synthetic-secret','scope':'drive.file'})
            if os.name!='nt': self.assertEqual(config.stat().st_mode&0o777,0o600)
            with self.assertRaisesRegex(ValueError,'already exists'):module.prepare(client,config)

    def test_invalid_client_cannot_inject_config_fields(self):
        with tempfile.TemporaryDirectory() as directory:
            root=pathlib.Path(directory); client=root/'client.json'
            for secret in ['secret\nscope=drive','secret\rfoo','secret\x00foo']:
                client.write_text(json.dumps({'installed':{'client_id':'test.apps.googleusercontent.com','client_secret':secret}}))
                with self.assertRaises(ValueError):module.prepare(client,root/'out.conf')
                self.assertFalse((root/'out.conf').exists())

if __name__=='__main__':unittest.main()
