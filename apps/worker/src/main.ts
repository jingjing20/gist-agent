import 'reflect-metadata';
import { loadWorkspaceEnv, workerConfig } from '@gist/config';
import { initLangfuse } from '@gist/llm';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';

async function bootstrap(): Promise<void> {
  loadWorkspaceEnv();
  initLangfuse({ serviceName: 'gist-agent-worker' });
  const app = await NestFactory.create(AppModule);
  app.enableShutdownHooks();
  const { healthPort } = workerConfig();
  await app.listen(healthPort, '0.0.0.0');
  console.log(`Worker health server listening on http://localhost:${healthPort}`);
}

void bootstrap();
