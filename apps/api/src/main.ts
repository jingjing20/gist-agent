import 'reflect-metadata';
import { loadWorkspaceEnv } from '@gist/config';
loadWorkspaceEnv();

import { initLangfuse } from '@gist/llm';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';

async function bootstrap() {
    initLangfuse({ serviceName: 'gist-agent-api' });
    const app = await NestFactory.create(AppModule);
    app.enableShutdownHooks();
    app.enableCors();
    app.setGlobalPrefix('api');
    const port = Number(process.env.SERVER_PORT) || 3000;
    await app.listen(port);
    console.log(`Server running at http://localhost:${port}`);
}

bootstrap();
