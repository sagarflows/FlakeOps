const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');

assert.equal(process.getuid(), 65534);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
assert.match(fs.readFileSync('/proc/self/status', 'utf8'), /^CapEff:\s+0+$/m);
assert.match(fs.readFileSync('/proc/self/status', 'utf8'), /^NoNewPrivs:\s+1$/m);
assert.match(fs.readFileSync('/proc/mounts', 'utf8'), /^\S+ \/ \S+ ro[, ]/m);
assert.deepEqual(Object.keys(process.env).filter(key => !['PATH', 'HOME', 'CI', 'TMPDIR', 'PWD'].includes(key)), []);
assert.equal(fs.existsSync('/var/run/docker.sock'), false);
assert.deepEqual(fs.readdirSync('.').sort(), ['fixture.test.js', 'node_modules', 'package-lock.json', 'package.json']);
assert.equal(fs.readFileSync('fixture.test.js', 'utf8'), '// reviewed');
const output = process.argv.find(arg => arg.startsWith('--outputFile=')).split('=')[1];
fs.writeFileSync(output, JSON.stringify({ probe: 'credential-free' }));
