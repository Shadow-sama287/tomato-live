import http from 'node:http';
import { createTomatoApp } from './app';
import { attachWebSocketServer } from './infra/realtime/wsServer';

async function main() {
  const ctx = await createTomatoApp();
  const server = http.createServer(ctx.app);

  attachWebSocketServer(server, {
    broker: ctx.broker,
    db: ctx.db,
    locationStore: ctx.locationStore,
    jwtSecret: ctx.config.jwtSecret,
  });

  server.listen(ctx.config.port, () => {
    console.log('');
    console.log('======================================================');
    console.log(`  Tomato Live Backend listening on http://localhost:${ctx.config.port}`);
    console.log(`  OpenAPI Docs:  http://localhost:${ctx.config.port}/docs`);
    console.log(`  Health Check:  http://localhost:${ctx.config.port}/health`);
    console.log(`  Drivers:       db=${ctx.db.driver} geo=${ctx.locationStore.driver} queue=${ctx.queue.driver}`);
    console.log(`  Eval Hooks:    ${ctx.config.enableEvalEndpoints ? 'ENABLED' : 'DISABLED'}`);
    console.log(`  AI Support:    ${ctx.config.geminiApiKey ? `Gemini (${ctx.config.geminiModel})` : 'Deterministic Grounded Tools'}`);
    console.log('======================================================');
    console.log('');
  });

  const handleSignal = async (sig: string) => {
    console.log(`\nReceived ${sig}, shutting down gracefully...`);
    server.close();
    await ctx.shutdown();
    process.exit(0);
  };

  process.on('SIGINT', () => void handleSignal('SIGINT'));
  process.on('SIGTERM', () => void handleSignal('SIGTERM'));
}

main().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
