import { connect as cfConnect } from 'cloudflare:sockets';
import { createApp } from './app.mjs';
import { createConnect } from './sockets.mjs';

const app = createApp({ connect: createConnect(cfConnect) });

export default {
  fetch: (request, env) => app.fetch(request, env),
};
