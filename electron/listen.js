'use strict';

const fs = require('node:fs');
const path = require('node:path');

/** Listen on the preferred port, or on any free port if it is taken (for example by the CLI). Resolves to the port in use. */
function listenWithFallback(server, preferred, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const attempt = (port) => {
      const onError = (err) => {
        if (err.code === 'EADDRINUSE' && port !== 0) attempt(0);
        else reject(err);
      };
      server.once('error', onError);
      server.listen(port, host, () => {
        server.off('error', onError);
        resolve(server.address().port);
      });
    };
    attempt(preferred);
  });
}

/** Agents read this file to find the server, because the port is not always 4747. */
function writePortFile(dir, port) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'port'), `${port}\n`, { mode: 0o600 });
}

module.exports = { listenWithFallback, writePortFile };
