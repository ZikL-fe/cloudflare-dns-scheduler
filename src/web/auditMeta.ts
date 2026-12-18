export type AuditTone = 'success' | 'info' | 'warn' | 'danger' | 'neutral';

export function auditMeta(action: string): { label: string; tone: AuditTone } {
  switch (action) {
    case 'dns.updated': return { label: 'DNS 已更新', tone: 'success' };
    case 'dns.failed': return { label: 'DNS 同步失败', tone: 'danger' };
    case 'dns.recovered': return { label: 'DNS 已恢复', tone: 'info' };
    case 'dns.verify_passed': return { label: 'DNS 验证通过', tone: 'success' };
    case 'dns.verify_failed': return { label: 'DNS 验证异常', tone: 'danger' };
    case 'bark.updated': return { label: 'Bark 配置更新', tone: 'info' };
    case 'bark.tested': return { label: 'Bark 测试成功', tone: 'success' };
    case 'bark.test_failed': return { label: 'Bark 测试失败', tone: 'danger' };
    case 'bark.failed': return { label: 'Bark 告警失败', tone: 'danger' };
    case 'auth.login': return { label: '登录成功', tone: 'success' };
    case 'auth.login_failed': return { label: '登录失败', tone: 'danger' };
    case 'auth.mfa_failed': return { label: '二次验证失败', tone: 'danger' };
    case 'auth.logout': return { label: '退出登录', tone: 'neutral' };
    case 'auth.setup_started': return { label: '开始初始化', tone: 'info' };
    case 'auth.setup_failed': return { label: '初始化失败', tone: 'danger' };
    case 'auth.admin_created': return { label: '管理员已创建', tone: 'success' };
    case 'auth.mfa_enabled': return { label: '启用双因素', tone: 'success' };
    case 'auth.password_changed': return { label: '密码已修改', tone: 'info' };
    case 'auth.password_change_failed': return { label: '改密失败', tone: 'danger' };
    case 'auth.recovery_regenerated': return { label: '恢复码已重置', tone: 'info' };
    case 'target.created': return { label: '新增目标', tone: 'info' };
    case 'target.updated': return { label: '更新目标', tone: 'info' };
    case 'target.deleted': return { label: '删除目标', tone: 'warn' };
    case 'integration.created': return { label: '新增凭据', tone: 'info' };
    case 'integration.updated': return { label: '更新凭据', tone: 'info' };
    case 'integration.deleted': return { label: '删除凭据', tone: 'warn' };
    case 'integration.tested': return { label: '凭据测试', tone: 'neutral' };
    case 'scheduler.paused': return { label: '暂停调度', tone: 'warn' };
    case 'scheduler.resumed': return { label: '恢复调度', tone: 'success' };
    default: return { label: action, tone: 'neutral' };
  }
}
