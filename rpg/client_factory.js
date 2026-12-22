// rpg/client_factory.js
// Shared factory for lazy RpgClient creation.

import { RpgClient } from "./rpg_client.js";

// TPPC invalidates the previous login for the same trainer. Commands and
// scheduled jobs must use the same cookie jar, even across module boundaries.
let client = null;

export function createRpgClientFactory() {
  return () => {
    if (!client || client.username !== process.env.RPG_USERNAME || client.password !== process.env.RPG_PASSWORD) {
      client = new RpgClient();
    }
    return client;
  };
}
