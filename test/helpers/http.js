const servers = new WeakMap();

// Express has no app.request() seam; use a real loopback server per app instead.
export function request(app, path, init = {}) {
  let server = servers.get(app);
  if (!server) {
    server = app.listen(0, '127.0.0.1');
    server.unref();
    servers.set(app, server);
  }
  return new Promise((done, reject) => {
    const send = () => {
      const { port } = server.address();
      fetch(`http://127.0.0.1:${port}${path}`, init).then(done, reject);
    };
    if (server.listening) send();
    else server.once('listening', send);
  });
}
