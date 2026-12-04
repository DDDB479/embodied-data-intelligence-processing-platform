import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

from test_production_check import encoded_image, write_hdf5_episode, write_umi_session


spec = importlib.util.spec_from_file_location('episode_signals', Path(__file__).parents[1] / 'tools' / 'episode_signals.py')
signals = importlib.util.module_from_spec(spec)
spec.loader.exec_module(signals)


class EpisodeSignalTests(unittest.TestCase):
    def test_hdf5_state_and_action_channels_are_compact_and_measured(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            rgb = encoded_image(root, 'frame.jpg', 'mjpeg', 'yuvj420p', 'rgb24')
            depth = encoded_image(root, 'depth.png', 'png', 'gray', 'gray')
            episode = root / '68'
            episode.mkdir()
            files = [write_hdf5_episode(episode, f'{index}.hdf5', index * 50, rgb, depth) for index in range(3)]
            manifest = root / 'manifest.json'
            manifest.write_text(json.dumps({
                'sourceRoot': str(root),
                'files': [{'relativePath': path.name, 'sourceRelativePath': f'68/{path.name}'} for path in files],
            }), encoding='utf-8')
            result = signals.load_hdf5(manifest, 2)
            self.assertTrue(result['ok'])
            self.assertEqual(result['frameCount'], 3)
            self.assertEqual(result['durationSeconds'], 0.1)
            self.assertEqual(len(result['times']), 2)
            self.assertEqual(len(result['channels'][0]['state']), 2)
            self.assertEqual(result['groups'][0]['id'], 'joints')
            self.assertEqual(result['channels'][0]['metrics']['mae'], 0.0)
            self.assertFalse(result['coordinate']['verified'])

    def test_umi_tracker_pose_is_not_mislabelled_as_tool_frame(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            session = root / 'session_00001'
            write_umi_session(session)
            manifest = root / 'umi.json'
            manifest.write_text(json.dumps({
                'sourceRoot': str(root),
                'required': {
                    'rgbTimestamps': 'session_00001/single_hand/RGB_Images/timestamps.csv',
                    'vive': 'session_00001/single_hand/Merged_Trajectory/vut_raw.csv',
                    'clamp': 'session_00001/single_hand/Clamp_Data/clamp_timebase.csv',
                },
            }), encoding='utf-8')
            result = signals.load_umi(manifest, 100)
            self.assertTrue(result['ok'])
            self.assertEqual(result['frameCount'], 12)
            self.assertEqual(len(result['trajectory']['positions']), 12)
            self.assertEqual(result['coordinate']['frame'], 'vive_tracker')
            self.assertFalse(result['coordinate']['verified'])
            self.assertIn('工具坐标', result['coordinate']['note'])


if __name__ == '__main__':
    unittest.main()
