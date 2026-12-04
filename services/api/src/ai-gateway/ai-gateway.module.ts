import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { AvailabilityModule } from '../availability/availability.module.js';
import { BookingsModule } from '../bookings/bookings.module.js';
import { TutorsModule } from '../tutors/tutors.module.js';
import { ToolDispatcher } from '../assistant/assistant.tools.js';
import { MonitoringModule } from '../monitoring/monitoring.module.js';
import { AiGatewayController } from './ai-gateway.controller.js';
import { AiToolsController } from './ai-tools.controller.js';
import { MultiAgentTask } from './tasks/multi-agent/multi-agent.task.js';
import { PlanAndActTask } from './tasks/plan-and-act/plan-and-act.task.js';
import { PrincipalGuard } from './auth/principal.guard.js';
import { AiCacheService } from './cache/ai-cache.service.js';
import { ConfirmationService } from './confirmation/confirmation.service.js';
import { RateLimitService } from './limits/rate-limit.service.js';
import { RedisService } from './limits/redis.service.js';
import { LlmModule } from './llm/llm.module.js';
import { RagModule } from './rag/rag.module.js';
import { ChatTask } from './tasks/chat.task.js';
import { AI_TASKS, TaskRegistryService, type TaskDefinition } from './tasks/task-registry.js';
import { BookingToolsProvider } from './tools/booking.tools.js';
import { HelpArticlesTool } from './tools/help-articles.tool.js';
import { AI_TOOLS, ToolRegistryService, type ToolDefinition } from './tools/tool-registry.js';
import { UsageLogService } from './usage/usage-log.service.js';

@Module({
  imports: [
    AuthModule,
    RagModule,
    MonitoringModule,
    LlmModule,
    TutorsModule,
    AvailabilityModule,
    BookingsModule,
  ],
  controllers: [AiGatewayController, AiToolsController],
  providers: [
    PrincipalGuard,
    RedisService,
    RateLimitService,
    AiCacheService,
    UsageLogService,
    ConfirmationService,
    ToolDispatcher,
    HelpArticlesTool,
    BookingToolsProvider,
    {
      provide: AI_TOOLS,
      useFactory: (
        helpArticles: HelpArticlesTool,
        booking: BookingToolsProvider,
      ): ToolDefinition[] => [helpArticles, ...booking.tools],
      inject: [HelpArticlesTool, BookingToolsProvider],
    },
    ToolRegistryService,
    ChatTask,
    PlanAndActTask,
    MultiAgentTask,
    {
      provide: AI_TASKS,
      useFactory: (
        chat: ChatTask,
        planAndAct: PlanAndActTask,
        multiAgent: MultiAgentTask,
      ): TaskDefinition[] => [chat, planAndAct, multiAgent],
      inject: [ChatTask, PlanAndActTask, MultiAgentTask],
    },
    TaskRegistryService,
  ],
  // Re-exported so `AssistantModule` can move its booking flow onto the same
  // Bedrock router, rate limit, token budget and usage log as `/ai/chat`,
  // without duplicating any of this wiring.
  exports: [LlmModule, RateLimitService, UsageLogService],
})
export class AiGatewayModule {}
