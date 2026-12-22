import { z } from 'zod';
import { BARK_LEVELS } from '../bark.js';
import { HttpError } from '../errors.js';
import { parseInput, type RouteContext } from './common.js';

const barkSchema = z.object({
  enabled: z.boolean(),
  serverUrl: z.string().min(1).max(500),
  deviceKey: z.string().max(512).optional().default(''),
  group: z.string().max(60).optional().default('TempoDNS'),
  level: z.enum(BARK_LEVELS).optional(),
  successLevel: z.enum(BARK_LEVELS).optional(),
  failureLevel: z.enum(BARK_LEVELS).optional(),
});
const barkTestSchema = z.object({
  kind: z.enum(['success', 'failure']).optional(),
});

export function registerNotificationRoutes(ctx: RouteContext): void {
  const {
    app,
    services: { config, audit, bark },
    protectedRoute,
    getSession,
  } = ctx;

  app.get('/api/notifications/bark', protectedRoute, async () => ({ bark: bark.getSettings() }));

  app.put('/api/notifications/bark', protectedRoute, async (req) => {
    const session = getSession(req);
    const body = parseInput(barkSchema, req.body);
    const settings = bark.saveSettings(body);
    audit.log({
      actor: session.username,
      action: 'bark.updated',
      resourceType: 'bark_config',
      summary: `${settings.enabled ? '启用' : '停用'} Bark 通知，服务器 ${settings.serverUrl}`,
      metadata: { enabled: settings.enabled, successLevel: settings.successLevel, failureLevel: settings.failureLevel, level: settings.level, group: settings.group, deviceKeyChanged: Boolean(body.deviceKey?.trim()) },
      ip: req.ip,
    });
    return { bark: settings };
  });

  app.post('/api/notifications/bark/test', protectedRoute, async (req) => {
    const session = getSession(req);
    if (!bark.getSettings().configured) throw new HttpError(400, '请先保存 Bark 配置，再发送测试通知', 'bark_not_configured');
    const body: { kind?: 'success' | 'failure' } = req.body && typeof req.body === 'object' && !Array.isArray(req.body)
      ? parseInput(barkTestSchema, req.body)
      : {};
    const kind = body.kind ?? 'success';
    const result = await bark.send({
      title: 'TempoDNS · 测试通知',
      body: `Bark 通知通道测试成功。\n服务器时间：${new Date().toISOString()}\n控制台：${config.publicOrigin ?? 'TempoDNS'}`,
    }, { force: true, kind });
    if (result.status === 'failed') {
      audit.log({ actor: session.username, action: 'bark.test_failed', resourceType: 'bark_config', summary: `Bark 测试通知发送失败：${result.error ?? '未知错误'}`, metadata: { kind }, ip: req.ip });
      throw new HttpError(502, `Bark 发送失败：${result.error ?? '未知错误'}`, 'bark_failed');
    }
    if (result.status !== 'sent') throw new HttpError(400, 'Bark 配置不完整，请先保存 Device Key', 'bark_not_configured');
    audit.log({ actor: session.username, action: 'bark.tested', resourceType: 'bark_config', summary: 'Bark 测试通知发送成功', metadata: { kind }, ip: req.ip });
    return { ok: true, message: '测试通知已发送，请检查 Bark App' };
  });
}
