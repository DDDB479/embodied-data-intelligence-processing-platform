const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

test('HDF5 QC exposes robot profiles, physical dynamics and image quality evidence', () => {
  const checker = read('tools/production_check.py');
  const profiles = read('tools/robot_profiles.py');
  assert.match(profiles, /ROBOT_PROFILES/);
  assert.match(profiles, /cameraRoles/);
  assert.match(checker, /resolve_robot_profile/);
  assert.match(checker, /joint_dimension_profile/);
  assert.match(checker, /joint_limit/);
  assert.match(checker, /action_state_tracking/);
  assert.match(checker, /joint_velocity_spike/);
  assert.match(checker, /joint_acceleration_spike/);
  assert.match(checker, /overexposed_image/);
  assert.match(checker, /blurred_image/);
  assert.match(checker, /camera_shape_variance/);
  assert.match(checker, /CACHE_SCHEMA_VERSION = 2/);
});

test('quality settings can configure robots, motion thresholds and metadata gates', () => {
  const server = read('serve.js');
  const extensions = read('assets/extensions.js');
  const index = read('index.html');
  assert.match(server, /robotProfile: process\.env\.TELEOP_ROBOT_PROFILE/);
  assert.match(server, /jointVelocityMax/);
  assert.match(server, /jointAccelerationMax/);
  assert.match(server, /requireJointMetadata/);
  assert.match(extensions, /hdf5RobotProfile/);
  assert.match(extensions, /hdf5VelocityMax/);
  assert.match(extensions, /hdf5RequireCalibration/);
  assert.match(index, /extensions\.js\?v=20261209-v83/);
});
