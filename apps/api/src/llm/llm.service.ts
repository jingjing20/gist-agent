import { Injectable, OnApplicationShutdown } from '@nestjs/common';
import { LlmClient, shutdownLangfuse } from '@gist/llm';

@Injectable()
export class LlmService extends LlmClient implements OnApplicationShutdown {
    async onApplicationShutdown(): Promise<void> {
        await shutdownLangfuse();
    }
}
