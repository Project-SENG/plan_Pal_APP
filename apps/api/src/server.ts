import { createApp } from './app.js';
import { ConfigurationError, readApiConfig } from './config.js';
import { PostgresDatabase } from './database.js';
import { identityConfig, SupabaseIdentity } from './modules/identity/auth.js';
import { readAllowedOrigins } from './modules/identity/origins.js';
import OpenAI from 'openai';
import { transcriptionConfig } from './modules/transcription/config.js';
import { createOpenAITranscriber } from './modules/transcription/provider.js';
import { commandsConfig } from './modules/commands/config.js';
import { createOpenAIInterpreter } from './modules/commands/provider.js';
import { readOwnerLimits } from './security/limits.js';
import { stdoutAccessLog } from './security/access-log.js';

async function main() {
  const config = readApiConfig(process.env);
  const identity = identityConfig(process.env);
  const voice = transcriptionConfig(process.env); // DC-020: undefined (off) unless TRANSCRIPTION_ENABLED=true
  const commands = commandsConfig(process.env); // DC-021: undefined (off) unless COMMANDS_ENABLED=true
  const limits = readOwnerLimits(process.env); // DC-029: per-owner provider limits (defaults in security/limits.ts)
  const accessLog = (process.env.API_ACCESS_LOG ?? '').trim().toLowerCase();
  if (!['', 'on', 'off'].includes(accessLog)) throw new ConfigurationError(['API_ACCESS_LOG']);
  const app = createApp({ database: new PostgresDatabase(config.databaseUrl),
    ...(accessLog === 'off' ? {} : { accessLog: stdoutAccessLog }), // DC-029: allow-listed fields only
    ...(identity ? { identity: new SupabaseIdentity(identity) } : {}),
    allowedOrigins: readAllowedOrigins(process.env.ALLOWED_ORIGINS),
    ...(voice ? { transcription: {
      provider: createOpenAITranscriber(new OpenAI({ apiKey: voice.apiKey, maxRetries: 0 })),
      model: voice.model, allowedOwners: voice.allowedOwners, limits: limits.transcription,
    } } : {}),
    ...(commands ? { commands: {
      provider: createOpenAIInterpreter(new OpenAI({ apiKey: commands.apiKey, maxRetries: 0 })),
      model: commands.model, allowedOwners: commands.allowedOwners,
      perMinute: limits.commands.perMinute, perDay: limits.commands.perDay,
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
