import { createApp } from './app.js';
import { ConfigurationError, readApiConfig, readTrustedProxies } from './config.js';
import { PostgresDatabase } from './database.js';
import { identityConfig, SupabaseIdentity } from './modules/identity/auth.js';
import { readAllowedOrigins } from './modules/identity/origins.js';
import OpenAI from 'openai';
import { transcriptionConfig } from './modules/transcription/config.js';
import { accountErasureConfig, HttpDeletionMailer, SupabaseAccountAdmin } from './modules/account/provider.js';
import { createOpenAITranscriber } from './modules/transcription/provider.js';
import { commandsConfig } from './modules/commands/config.js';
import { createOpenAIInterpreter } from './modules/commands/provider.js';

async function main() {
  const config = readApiConfig(process.env);
  const identity = identityConfig(process.env);
  const erasure = accountErasureConfig(process.env); // DC-040: owner-supplied; deletion answers 503 without it
  const voice = transcriptionConfig(process.env); // DC-020: undefined (off) unless TRANSCRIPTION_ENABLED=true
  const verifier = identity ? new SupabaseIdentity(identity) : undefined;
  const commands = commandsConfig(process.env); // DC-021: undefined (off) unless COMMANDS_ENABLED=true
  const app = createApp({ database: new PostgresDatabase(config.databaseUrl),
    trustedProxies: readTrustedProxies(process.env),
    ...(verifier ? { identity: verifier } : {}),
    account: {
      ...(verifier ? { sessions: verifier } : {}),
      ...(erasure.admin ? { admin: new SupabaseAccountAdmin(erasure.admin) } : {}),
      ...(erasure.mail ? { mailer: new HttpDeletionMailer(erasure.mail) } : {}),
      ...(erasure.publicOrigin ? { publicOrigin: erasure.publicOrigin } : {}),
    },
    allowedOrigins: readAllowedOrigins(process.env.ALLOWED_ORIGINS),
    ...(voice ? { transcription: {
      provider: createOpenAITranscriber(new OpenAI({ apiKey: voice.apiKey, maxRetries: 0 })),
      model: voice.model, allowedOwners: voice.allowedOwners,
    } } : {}),
    ...(commands ? { commands: {
      provider: createOpenAIInterpreter(new OpenAI({ apiKey: commands.apiKey, maxRetries: 0 })),
      model: commands.model, allowedOwners: commands.allowedOwners,
    } } : {}),
  });
  const stop = () => { void app.close().catch(() => { process.exitCode = 1; }); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  await app.listen({ host: config.host, port: config.port });
  process.stdout.write('Plan Pal API started.\n');
}

void main().catch((error: unknown) => {
  process.stderr.write(error instanceof ConfigurationError ? `${error.message}\n` : 'API startup failed.\n');
  process.exitCode = 1;
});
