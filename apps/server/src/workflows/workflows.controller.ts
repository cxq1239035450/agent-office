import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import type {
  ResumeWorkflowRequest,
  StartWorkflowRequest,
} from '@agent-office/shared';
import { WorkflowService } from './workflow.service';

@Controller('api/rooms/:roomId/workflows')
export class WorkflowsController {
  constructor(private readonly workflows: WorkflowService) {}

  @Get()
  list(@Param('roomId') roomId: string) {
    return this.workflows.list(roomId);
  }

  @Get('availability')
  availability(@Param('roomId') roomId: string) {
    return this.workflows.availability(roomId);
  }

  @Get(':runId')
  get(@Param('roomId') roomId: string, @Param('runId') id: string) {
    return this.workflows.get(roomId, id);
  }

  @Post()
  start(
    @Param('roomId') roomId: string,
    @Body() request: StartWorkflowRequest,
  ) {
    return this.workflows.start(roomId, request);
  }

  @Post(':runId/resume')
  @HttpCode(200)
  resume(
    @Param('roomId') roomId: string,
    @Param('runId') id: string,
    @Body() request: ResumeWorkflowRequest,
  ) {
    return this.workflows.resume(roomId, id, request);
  }
}
