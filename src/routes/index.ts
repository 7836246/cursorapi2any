/**
 * 路由注册
 */

import { Express } from 'express';
import { chatRouter } from './chat';
import { responsesRouter } from './responses';
import { messagesRouter } from './messages';
import { adminRouter } from './admin';

export function registerRoutes(app: Express): void {
  app.use(chatRouter);
  app.use(responsesRouter);
  app.use(messagesRouter);
  app.use(adminRouter);
}
