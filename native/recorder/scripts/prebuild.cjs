// Prebuild's --target is a Node-API version for --runtime napi. Select the
// Node header version separately, and use our node-gyp with VS 2026 support.
const createGyp = require('node-gyp');
const options = require('prebuild/rc');
const { config } = require('../package.json');

const gyp = createGyp();
const parseArgv = gyp.parseArgv.bind(gyp);
gyp.parseArgv = (argv) => {
  parseArgv(argv);
  gyp.opts.target = config.node_headers;
  // A stale npm_config_nodedir must not override the pinned headers.
  delete gyp.opts.nodedir;
};
options.gyp = gyp;

require('prebuild/bin');
