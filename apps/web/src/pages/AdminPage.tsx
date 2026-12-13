/**
 * `AdminPage` — system administration (`/admin`, admin only).
 *
 * Four KPI cards on top, then five tabs:
 *   1. 用户列表        users, roles, quota, group, enable/disable
 *   2. 待审核队列      approve / reject registrations
 *   3. 用户组与配额    group CRUD + per-group IPTV access + quota
 *   4. 全站任务监控    every user's tasks, force-stop
 *   5. 系统设置与审计  SystemSettings form + audit log browser
 *
 * Every field maps onto a shared schema (`AdminCreateUserSchema`,
 * `UpdateGroupSchema`, `UpdateSystemSettingsSchema`, …) so the forms cannot
 * produce a payload the server will reject, and the enums (roles, statuses,
 * audit actions) come straight from `@m3u8-studio/shared`.
 */

import { useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  Activity,
  AlertTriangle,
  Check,
  CheckCircle2,
  ClipboardList,
  Database,
  FolderCog,
  HardDrive,
  Pause,
  RefreshCw,
  Search,
  Settings2,
  ShieldCheck,
  Trash2,
  Tv,
  UserPlus,
  Users as UsersIcon,
  X,
} from 'lucide-react';
import {
  AuditActionSchema,
  UserRoleSchema,
  UserStatusSchema,
  type AuditLog,
  type AuthUser,
  type SystemSettings,
  type TaskRecord,
  type UserGroup,
  type UserRole,
  type UserStatus,
} from '@m3u8-studio/shared';

import { cn, formatBytes, formatDateTime, formatRelativeTime, formatSpeed, taskDisplayTitle } from '@/lib/utils';
import { Badge, ProgressBar, TaskStatusPill } from '@/components/ui/Badge';
import { Button, IconButton } from '@/components/ui/Button';
import { Card, CardHeader, Panel, SectionTitle } from '@/components/ui/Card';
import { Checkbox, Field, Input, Select, Switch } from '@/components/ui/Form';
import { ConfirmDialog, Modal } from '@/components/ui/Overlay';
import { ThemeToggle } from '@/components/ThemeToggle';
import {
  useAdminCreateUser,
  useAdminDeleteUser,
  useAdminGroups,
  useAdminStats,
  useAdminStopTask,
  useAdminTasks,
  useAdminUpdateUser,
  useAdminUsers,
  useApproveUser,
  useAuditLogs,
  useCreateGroup,
  useDeleteGroup,
  useGroupIptvAccess,
  useAdminIptvSources,
  usePendingUsers,
  useRejectUser,
  useSetGroupIptvAccess,
  useSystemSettings,
  useUpdateGroup,
  useUpdateSystemSettings,
} from '@/hooks/queries';

import { AdminIptvSourcesTab } from '@/components/admin/AdminIptvSourcesTab';
import { AdminStorageTab } from '@/components/admin/AdminStorageTab';

type AdminTab = 'users' | 'pending' | 'groups' | 'tasks' | 'settings';
type AdminTabId = AdminTab | 'iptv' | 'files';

const ALL_TABS: ReadonlyArray<{ id: AdminTabId; label: string; icon: typeof UsersIcon }> = [
  { id: 'users', label: '用户列表', icon: UsersIcon },
  { id: 'pending', label: '待审核', icon: ClipboardList },
  { id: 'groups', label: '用户组与配额', icon: FolderCog },
  { id: 'iptv', label: 'IPTV 订阅源', icon: Tv },
  { id: 'tasks', label: '全站任务', icon: Activity },
  { id: 'files', label: '文件与存储', icon: HardDrive },
  { id: 'settings', label: '系统设置与审计', icon: Settings2 },
];

/* -------------------------------------------------------------------------- */
/* KPI cards                                                                */
/* -------------------------------------------------------------------------- */

function KpiCard({
  label,
  value,
  hint,
  icon,
  tone = 'accent',
  progress,
}: {
  label: string;
  value: string;
  hint?: string;
  icon: React.ReactNode;
  tone?: 'accent' | 'success' | 'warning' | 'recording' | 'info';
  progress?: number;
}) {
  const toneClass =
    tone === 'success'
      ? 'text-[var(--status-success)]'
      : tone === 'warning'
        ? 'text-[var(--status-warning)]'
        : tone === 'recording'
          ? 'text-[var(--status-recording)]'
          : tone === 'info'
            ? 'text-[var(--status-info)]'
            : 'text-[var(--accent-primary)]';

  return (
    <Card className="gap-1.5">
      <div className="flex items-center gap-1.5">
        <span className={cn('flex items-center', toneClass)}>{icon}</span>
        <span className="text-[10px] font-semibold uppercase tracking-[0.1em] text-[var(--text-muted)]">
          {label}
        </span>
      </div>
      <p className={cn('text-[22px] font-semibold leading-none tabular-nums tracking-[-0.02em]', toneClass)}>
        {value}
      </p>
      {hint !== undefined ? <p className="truncate text-[10px] text-[var(--text-muted)]">{hint}</p> : null}
      {progress !== undefined ? (
        <ProgressBar value={progress} size={4} tone={tone === 'accent' ? 'accent' : tone === 'recording' ? 'recording' : 'warning'} />
      ) : null}
    </Card>
  );
}

/* -------------------------------------------------------------------------- */
/* Users tab                                                                */
/* -------------------------------------------------------------------------- */

const ROLE_LABEL: Record<UserRole, string> = { admin: '管理员', user: '普通用户' };
const STATUS_LABEL: Record<UserStatus, string> = { pending: '待审核', approved: '已通过', rejected: '已拒绝' };

function UserRow({
  user,
  groups,
  onEdit,
  onDelete,
}: {
  user: AuthUser;
  groups: UserGroup[];
  onEdit: (user: AuthUser) => void;
  onDelete: (user: AuthUser) => void;
}) {
  const update = useAdminUpdateUser();
  const ratio =
    user.storageQuotaBytes > 0 ? Math.min(1, user.storageUsedBytes / user.storageQuotaBytes) : null;

  return (
    <tr className="border-b border-[var(--border-subtle)] transition-colors last:border-b-0 hover:bg-[var(--bg-canvas)]">
      <td className="px-2 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="grid h-6 w-6 shrink-0 place-items-center rounded-full bg-[var(--status-neutral-soft)] text-[10px] font-semibold uppercase text-[var(--text-secondary)]">
            {user.username.slice(0, 2)}
          </span>
          <div className="min-w-0">
            <p className="truncate text-[12px] font-medium text-[var(--text-primary)]">{user.username}</p>
            <p className="truncate text-[10px] text-[var(--text-muted)]">{user.email ?? `ID ${user.id}`}</p>
          </div>
        </div>
      </td>
      <td className="px-2 py-2">
        <Badge tone={user.role === 'admin' ? 'accent' : 'neutral'}>{ROLE_LABEL[user.role]}</Badge>
      </td>
      <td className="px-2 py-2">
        <Badge
          tone={
            user.status === 'approved' ? 'success' : user.status === 'pending' ? 'warning' : 'recording'
          }
        >
          {STATUS_LABEL[user.status]}
        </Badge>
      </td>
      <td className="px-2 py-2">
        <Select
          value={user.groupId ?? ''}
          onChange={(event) =>
            void update.mutateAsync({
              identifier: user.id,
              body: { groupId: event.target.value === '' ? null : event.target.value },
            })
          }
          options={[
            { value: '', label: '未分组' },
            ...groups.map((group) => ({ value: group.id, label: group.name })),
          ]}
          className="!h-6 !w-[112px] !text-[11px]"
          aria-label={`调整 ${user.username} 的用户组`}
        />
      </td>
      <td className="px-2 py-2">
        <div className="flex items-center gap-1.5">
          <ProgressBar
            value={ratio === null ? 0 : ratio * 100}
            size={4}
            tone={ratio !== null && ratio > 0.9 ? 'recording' : 'accent'}
            className="w-[56px]"
          />
          <span className="text-[10px] tabular-nums text-[var(--text-muted)]">
            {formatBytes(user.storageUsedBytes)}
          </span>
        </div>
      </td>
      <td className="px-2 py-2 text-[10px] text-[var(--text-muted)]">
        {user.lastLoginAt === null || user.lastLoginAt === undefined
          ? '从未登录'
          : formatRelativeTime(user.lastLoginAt)}
      </td>
      <td className="px-2 py-2">
        <div className="flex items-center justify-end gap-1">
          <Switch
            checked={user.isActive}
            onChange={(checked) =>
              void update.mutateAsync({ identifier: user.id, body: { isActive: checked } })
            }
            aria-label={`${user.isActive ? '停用' : '启用'} ${user.username}`}
          />
          <IconButton label="编辑用户" size="sm" onClick={() => onEdit(user)}>
            <Settings2 size={12} />
          </IconButton>
          <IconButton
            label="删除用户"
            size="sm"
            className="hover:text-[var(--status-recording)]"
            onClick={() => onDelete(user)}
          >
            <Trash2 size={12} />
          </IconButton>
        </div>
      </td>
    </tr>
  );
}

function UsersTab() {
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<UserStatus | ''>('');
  const [roleFilter, setRoleFilter] = useState<UserRole | ''>('');
  const [createOpen, setCreateOpen] = useState(false);
  const [editing, setEditing] = useState<AuthUser | null>(null);
  const [deleting, setDeleting] = useState<AuthUser | null>(null);

  const users = useAdminUsers({
    ...(query === '' ? {} : { q: query }),
    ...(statusFilter === '' ? {} : { status: statusFilter }),
    ...(roleFilter === '' ? {} : { role: roleFilter }),
  });
  const groups = useAdminGroups();
  const deleteUser = useAdminDeleteUser();

  const list = users.data ?? [];

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <Input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="搜索用户名 / 邮箱"
          leading={<Search size={13} />}
          className="!h-8 !w-full !text-[12px] sm:!w-[220px]"
          aria-label="搜索用户"
        />
        <Select
          value={statusFilter}
          onChange={(event) => setStatusFilter(event.target.value as UserStatus | '')}
          options={[
            { value: '', label: '全部状态' },
            ...UserStatusSchema.options.map((value) => ({ value, label: STATUS_LABEL[value] })),
          ]}
          className="!h-8 !w-[110px] !text-[12px]"
          aria-label="按状态筛选"
        />
        <Select
          value={roleFilter}
          onChange={(event) => setRoleFilter(event.target.value as UserRole | '')}
          options={[
            { value: '', label: '全部角色' },
            ...UserRoleSchema.options.map((value) => ({ value, label: ROLE_LABEL[value] })),
          ]}
          className="!h-8 !w-[110px] !text-[12px]"
          aria-label="按角色筛选"
        />
        <Button
          size="sm"
          variant="ghost"
          icon={<RefreshCw size={12} />}
          onClick={() => void users.refetch()}
          loading={users.isFetching}
          className="ml-auto"
        >
          刷新
        </Button>
        <Button size="sm" variant="primary" icon={<UserPlus size={12} />} onClick={() => setCreateOpen(true)}>
          新建用户
        </Button>
      </div>

      <div className="overflow-x-auto rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
        <table className="w-full table-auto border-collapse">
          <thead>
            <tr className="border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)]">
              {['用户', '角色', '状态', '用户组', '存储', '最近登录', '操作'].map((label) => (
                <th
                  key={label}
                  scope="col"
                  className={cn(
                    'px-2 py-1.5 text-[10px] font-medium uppercase tracking-[0.08em] text-[var(--text-muted)]',
                    label === '操作' ? 'text-right' : 'text-left',
                  )}
                >
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {list.map((user) => (
              <UserRow
                key={user.id}
                user={user}
                groups={groups.data ?? []}
                onEdit={setEditing}
                onDelete={setDeleting}
              />
            ))}
          </tbody>
        </table>

        {users.isPending ? (
          <p className="px-3 py-6 text-center text-[11px] text-[var(--text-muted)]">正在加载用户…</p>
        ) : list.length === 0 ? (
          <p className="px-3 py-6 text-center text-[11px] text-[var(--text-muted)]">没有匹配的用户</p>
        ) : null}
      </div>

      <CreateUserDialog
        open={createOpen}
        groups={groups.data ?? []}
        onClose={() => setCreateOpen(false)}
      />
      <EditUserDialog user={editing} groups={groups.data ?? []} onClose={() => setEditing(null)} />

      <ConfirmDialog
        open={deleting !== null}
        title="删除用户"
        tone="danger"
        message={
          <>
            将删除用户 <strong>{deleting?.username}</strong> 及其全部录制任务与文件记录。
            此操作不可撤销。
          </>
        }
        confirmLabel="永久删除"
        loading={deleteUser.isPending}
        onConfirm={() => {
          const target = deleting;
          if (target === null) return;
          void deleteUser.mutateAsync(target.id).finally(() => setDeleting(null));
        }}
        onCancel={() => setDeleting(null)}
      />
    </div>
  );
}

function CreateUserDialog({
  open,
  groups,
  onClose,
}: {
  open: boolean;
  groups: UserGroup[];
  onClose: () => void;
}) {
  const createUser = useAdminCreateUser();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState<UserRole>('user');
  const [email, setEmail] = useState('');
  const [groupId, setGroupId] = useState('');

  const submit = async (): Promise<void> => {
    try {
      await createUser.mutateAsync({
        username: username.trim(),
        password,
        role,
        status: 'approved',
        ...(email.trim() === '' ? {} : { email: email.trim() }),
        ...(groupId === '' ? {} : { groupId }),
      });
      onClose();
      setUsername('');
      setPassword('');
      setEmail('');
      setRole('user');
      setGroupId('');
    } catch {
      /* the mutation surfaces the error to the caller; keep the dialog open */
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="新建用户"
      description="由管理员直接创建，账号默认已审核通过"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button
            variant="primary"
            loading={createUser.isPending}
            disabled={username.trim().length < 3 || password.length < 8}
            onClick={() => void submit()}
          >
            创建
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-2.5">
        <Field label="用户名" required hint="3-32 位，字母数字下划线点划线">
          <Input value={username} onChange={(event) => setUsername(event.target.value)} autoFocus maxLength={32} />
        </Field>
        <Field label="初始密码" required hint="至少 8 位">
          <Input type="password" value={password} onChange={(event) => setPassword(event.target.value)} maxLength={128} />
        </Field>
        <Field label="邮箱">
          <Input type="email" value={email} onChange={(event) => setEmail(event.target.value)} placeholder="可选" />
        </Field>
        <div className="grid gap-2.5 sm:grid-cols-2">
          <Field label="角色">
            <Select
              value={role}
              onChange={(event) => setRole(event.target.value as UserRole)}
              options={UserRoleSchema.options.map((value) => ({ value, label: ROLE_LABEL[value] }))}
            />
          </Field>
          <Field label="用户组">
            <Select
              value={groupId}
              onChange={(event) => setGroupId(event.target.value)}
              options={[
                { value: '', label: '默认分组' },
                ...groups.map((group) => ({ value: group.id, label: group.name })),
              ]}
            />
          </Field>
        </div>
        {createUser.isError ? (
          <p className="text-[11px] text-[var(--status-recording)]">
            {createUser.error instanceof Error ? createUser.error.message : '创建失败'}
          </p>
        ) : null}
      </div>
    </Modal>
  );
}

function EditUserDialog({
  user,
  groups,
  onClose,
}: {
  user: AuthUser | null;
  groups: UserGroup[];
  onClose: () => void;
}) {
  const update = useAdminUpdateUser();
  const [password, setPassword] = useState('');
  const [quotaMb, setQuotaMb] = useState('');
  const [role, setRole] = useState<UserRole>('user');
  const [status, setStatus] = useState<UserStatus>('approved');
  const [groupId, setGroupId] = useState('');

  // Re-seed the form whenever a different user is opened.
  const seededFor = useMemo(() => user?.id ?? null, [user?.id]);
  const [seededId, setSeededId] = useState<string | null>(null);
  if (seededFor !== seededId) {
    setSeededId(seededFor);
    setRole(user?.role ?? 'user');
    setStatus(user?.status ?? 'approved');
    setGroupId(user?.groupId ?? '');
    setQuotaMb(user !== null && user.storageQuotaBytes > 0 ? String(Math.round(user.storageQuotaBytes / (1024 * 1024))) : '');
    setPassword('');
  }

  const submit = async (): Promise<void> => {
    if (user === null) return;
    const body: Record<string, unknown> = { role, status, groupId: groupId === '' ? null : groupId };
    if (password.length >= 8) body.password = password;
    if (quotaMb.trim() !== '') {
      const value = Number.parseInt(quotaMb.trim(), 10);
      if (Number.isFinite(value) && value >= 0) body.storageQuotaBytes = value * 1024 * 1024;
    }
    try {
      await update.mutateAsync({ identifier: user.id, body });
      onClose();
    } catch {
      /* errors surface via `update.isError` */
    }
  };

  return (
    <Modal
      open={user !== null}
      onClose={onClose}
      title={`编辑用户 · ${user?.username ?? ''}`}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button variant="primary" loading={update.isPending} onClick={() => void submit()}>
            保存
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-2.5">
        <div className="grid gap-2.5 sm:grid-cols-2">
          <Field label="角色">
            <Select
              value={role}
              onChange={(event) => setRole(event.target.value as UserRole)}
              options={UserRoleSchema.options.map((value) => ({ value, label: ROLE_LABEL[value] }))}
            />
          </Field>
          <Field label="状态">
            <Select
              value={status}
              onChange={(event) => setStatus(event.target.value as UserStatus)}
              options={UserStatusSchema.options.map((value) => ({ value, label: STATUS_LABEL[value] }))}
            />
          </Field>
        </div>
        <Field label="用户组">
          <Select
            value={groupId}
            onChange={(event) => setGroupId(event.target.value)}
            options={[
              { value: '', label: '未分组' },
              ...groups.map((group) => ({ value: group.id, label: group.name })),
            ]}
          />
        </Field>
        <Field label="存储配额（MB）" hint="留空表示继承用户组配额，0 表示不限">
          <Input
            value={quotaMb}
            onChange={(event) => setQuotaMb(event.target.value.replace(/[^\d]/g, ''))}
            placeholder="例如 5120"
            inputMode="numeric"
          />
        </Field>
        <Field label="重置密码" hint="至少 8 位，留空则不修改">
          <Input type="password" value={password} onChange={(event) => setPassword(event.target.value)} maxLength={128} />
        </Field>
      </div>
    </Modal>
  );
}

/* -------------------------------------------------------------------------- */
/* Pending tab                                                              */
/* -------------------------------------------------------------------------- */

function PendingTab() {
  const pending = usePendingUsers();
  const approve = useApproveUser();
  const reject = useRejectUser();

  const list = pending.data ?? [];

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <p className="text-[11px] text-[var(--text-muted)]">
          新注册账号需要在这里审核通过后才能登录（由系统设置中的「注册需审核」开关控制）。
        </p>
        <Button
          size="sm"
          variant="ghost"
          icon={<RefreshCw size={12} />}
          className="ml-auto"
          loading={pending.isFetching}
          onClick={() => void pending.refetch()}
        >
          刷新
        </Button>
      </div>

      {pending.isPending ? (
        <p className="py-6 text-center text-[11px] text-[var(--text-muted)]">正在加载…</p>
      ) : list.length === 0 ? (
        <Card className="items-center py-10 text-center">
          <CheckCircle2 size={20} className="mx-auto text-[var(--status-success)]" />
          <p className="mt-2 text-[12px] font-medium text-[var(--text-primary)]">没有待审核的注册申请</p>
          <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">队列清空后会在这里提示</p>
        </Card>
      ) : (
        <ul className="flex flex-col gap-1.5">
          {list.map((user) => (
            <li key={user.id}>
              <Card className="flex-row items-center gap-2 py-2.5">
                <span className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-[var(--status-warning-soft)] text-[11px] font-semibold uppercase text-[var(--status-warning)]">
                  {user.username.slice(0, 2)}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[12px] font-medium text-[var(--text-primary)]">{user.username}</p>
                  <p className="truncate text-[10px] text-[var(--text-muted)]">
                    {user.email ?? '未填写邮箱'} · 注册于 {formatDateTime(user.createdAt)}
                  </p>
                </div>
                <Button
                  size="sm"
                  variant="primary"
                  icon={<Check size={12} />}
                  loading={approve.isPending && approve.variables === user.id}
                  onClick={() => void approve.mutateAsync(user.id)}
                >
                  通过
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  icon={<X size={12} />}
                  loading={reject.isPending && reject.variables === user.id}
                  onClick={() => void reject.mutateAsync(user.id)}
                  className="hover:text-[var(--status-recording)]"
                >
                  拒绝
                </Button>
              </Card>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Groups tab                                                               */
/* -------------------------------------------------------------------------- */

function GroupIptvAccessEditor({ group }: { group: UserGroup }) {
  const sources = useAdminIptvSources();
  const access = useGroupIptvAccess(group.id);
  const setAccess = useSetGroupIptvAccess();

  const [allowAll, setAllowAll] = useState<boolean | null>(null);
  const [selected, setSelected] = useState<Set<string> | null>(null);

  // Adopt the server state on first load (and after a save).
  const serverAllowAll = access.data?.allowAllSources ?? false;
  const serverIds = access.data?.sourceIds ?? [];
  const currentAllowAll = allowAll ?? serverAllowAll;
  const currentIds = selected ?? new Set(serverIds);

  const dirty =
    allowAll !== null || selected !== null
      ? currentAllowAll !== serverAllowAll ||
        currentIds.size !== serverIds.length ||
        serverIds.some((id) => !currentIds.has(id))
      : false;

  const save = (): void => {
    void setAccess
      .mutateAsync({
        groupId: group.id,
        body: {
          allowAllSources: currentAllowAll,
          sourceIds: currentAllowAll ? [] : Array.from(currentIds),
          speedLimitKbps: access.data?.speedLimitKbps ?? null,
        },
      })
      .then(() => {
        setAllowAll(null);
        setSelected(null);
      });
  };

  if (!group.canUseIptv) {
    return (
      <p className="text-[10px] text-[var(--text-muted)]">
        该用户组未开启 IPTV 功能，勾选上方「可用 IPTV」后可配置订阅源权限。
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-1.5">
      <Switch
        checked={currentAllowAll}
        onChange={(checked) => {
          setAllowAll(checked);
          if (checked) setSelected(new Set());
        }}
        label="允许访问全部订阅源"
        description="关闭后可逐个勾选允许的订阅源"
      />
      {!currentAllowAll ? (
        <div className="max-h-[148px] overflow-y-auto rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-1.5">
          {(sources.data ?? []).length === 0 ? (
            <p className="px-1 py-2 text-[10px] text-[var(--text-muted)]">还没有 IPTV 订阅源</p>
          ) : (
            <ul className="flex flex-col gap-1">
              {(sources.data ?? []).map((source) => (
                <li key={source.id}>
                  <Checkbox
                    checked={currentIds.has(source.id)}
                    onChange={() => {
                      const next = new Set(currentIds);
                      if (next.has(source.id)) next.delete(source.id);
                      else next.add(source.id);
                      setSelected(next);
                    }}
                    label={`${source.name}（${source.channelCount ?? 0}）`}
                  />
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
      {dirty ? (
        <Button
          size="sm"
          variant="primary"
          loading={setAccess.isPending}
          disabled={!currentAllowAll && currentIds.size === 0}
          onClick={save}
        >
          保存 IPTV 权限
        </Button>
      ) : null}
      {!currentAllowAll && currentIds.size === 0 ? (
        <p className="text-[10px] text-[var(--status-warning)]">
          关闭「全部订阅源」时至少要勾选一个订阅源，否则无法保存。
        </p>
      ) : null}
    </div>
  );
}

function GroupsTab() {
  const groups = useAdminGroups();
  const updateGroup = useUpdateGroup();
  const deleteGroup = useDeleteGroup();
  const [createOpen, setCreateOpen] = useState(false);
  const [deleting, setDeleting] = useState<UserGroup | null>(null);

  const list = groups.data ?? [];

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <p className="text-[11px] text-[var(--text-muted)]">
          用户组决定存储配额、并发上限、限速与 IPTV 权限。
        </p>
        <Button
          size="sm"
          variant="primary"
          icon={<UserPlus size={12} />}
          className="ml-auto"
          onClick={() => setCreateOpen(true)}
        >
          新建用户组
        </Button>
      </div>

      {groups.isPending ? (
        <p className="py-6 text-center text-[11px] text-[var(--text-muted)]">正在加载用户组…</p>
      ) : list.length === 0 ? (
        <p className="py-6 text-center text-[11px] text-[var(--text-muted)]">还没有用户组</p>
      ) : (
        <ul className="grid gap-2 lg:grid-cols-2">
          {list.map((group) => (
            <li key={group.id}>
              <Card className="gap-2.5">
                <CardHeader
                  title={
                    <span className="flex items-center gap-1.5">
                      {group.name}
                      {group.isDefault ? <Badge tone="accent">默认</Badge> : null}
                    </span>
                  }
                  description={`${group.memberCount ?? 0} 位成员 · 并发 ${group.maxConcurrentTasks}`}
                  actions={
                    <IconButton
                      label="删除用户组"
                      size="sm"
                      className="hover:text-[var(--status-recording)]"
                      onClick={() => setDeleting(group)}
                    >
                      <Trash2 size={12} />
                    </IconButton>
                  }
                />

                <div className="grid grid-cols-2 gap-2">
                  <Field label="存储配额（GB）">
                    <Input
                      defaultValue={
                        group.storageQuotaBytes > 0
                          ? String(Math.round(group.storageQuotaBytes / (1024 * 1024 * 1024)))
                          : ''
                      }
                      onBlur={(event) => {
                        const value = Number.parseInt(event.target.value.replace(/[^\d]/g, ''), 10);
                        if (!Number.isFinite(value)) return;
                        void updateGroup.mutateAsync({
                          id: group.id,
                          body: { storageQuotaBytes: value * 1024 * 1024 * 1024 },
                        });
                      }}
                      placeholder="0 = 不限"
                      inputMode="numeric"
                      className="!h-7 !text-[11px]"
                    />
                  </Field>
                  <Field label="并发任务上限">
                    <Input
                      defaultValue={String(group.maxConcurrentTasks)}
                      onBlur={(event) => {
                        const value = Number.parseInt(event.target.value.replace(/[^\d]/g, ''), 10);
                        if (!Number.isFinite(value) || value < 1 || value > 64) return;
                        void updateGroup.mutateAsync({
                          id: group.id,
                          body: { maxConcurrentTasks: value },
                        });
                      }}
                      inputMode="numeric"
                      className="!h-7 !text-[11px]"
                    />
                  </Field>
                  <Field label="限速（kbps）">
                    <Input
                      defaultValue={group.defaultSpeedLimitKbps ?? ''}
                      onBlur={(event) => {
                        const raw = event.target.value.replace(/[^\d]/g, '');
                        void updateGroup.mutateAsync({
                          id: group.id,
                          body: { defaultSpeedLimitKbps: raw === '' ? null : Number.parseInt(raw, 10) },
                        });
                      }}
                      placeholder="0 = 不限"
                      inputMode="numeric"
                      className="!h-7 !text-[11px]"
                    />
                  </Field>
                  <Field label="功能开关">
                    <div className="flex flex-col gap-1 pt-0.5">
                      <Switch
                        checked={group.canUseIptv}
                        onChange={(checked) =>
                          void updateGroup.mutateAsync({ id: group.id, body: { canUseIptv: checked } })
                        }
                        label="可用 IPTV"
                      />
                      <Switch
                        checked={group.canUseProxy}
                        onChange={(checked) =>
                          void updateGroup.mutateAsync({ id: group.id, body: { canUseProxy: checked } })
                        }
                        label="可用代理"
                      />
                    </div>
                  </Field>
                </div>

                <Panel>
                  <SectionTitle>IPTV 权限</SectionTitle>
                  <GroupIptvAccessEditor group={group} />
                </Panel>
              </Card>
            </li>
          ))}
        </ul>
      )}

      <CreateGroupDialog open={createOpen} onClose={() => setCreateOpen(false)} />

      <ConfirmDialog
        open={deleting !== null}
        title="删除用户组"
        tone="danger"
        message={
          <>
            将删除用户组 <strong>{deleting?.name}</strong>。组内 {deleting?.memberCount ?? 0} 位成员会被移动到默认分组。
          </>
        }
        confirmLabel="删除"
        loading={deleteGroup.isPending}
        onConfirm={() => {
          const target = deleting;
          if (target === null) return;
          void deleteGroup.mutateAsync(target.id).finally(() => setDeleting(null));
        }}
        onCancel={() => setDeleting(null)}
      />
    </div>
  );
}

function CreateGroupDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const createGroup = useCreateGroup();
  const [name, setName] = useState('');
  const [quotaGb, setQuotaGb] = useState('100');
  const [maxConcurrent, setMaxConcurrent] = useState('2');
  const [canUseIptv, setCanUseIptv] = useState(false);
  const [canUseProxy, setCanUseProxy] = useState(false);
  const [isDefault, setIsDefault] = useState(false);

  const submit = async (): Promise<void> => {
    try {
      await createGroup.mutateAsync({
        name: name.trim(),
        storageQuotaBytes: (Number.parseInt(quotaGb, 10) || 0) * 1024 * 1024 * 1024,
        maxConcurrentTasks: Math.min(64, Math.max(1, Number.parseInt(maxConcurrent, 10) || 2)),
        canUseIptv,
        canUseProxy,
        isDefault,
      });
      onClose();
      setName('');
    } catch {
      /* keep the dialog open, error shows below */
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="新建用户组"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button
            variant="primary"
            loading={createGroup.isPending}
            disabled={name.trim() === ''}
            onClick={() => void submit()}
          >
            创建
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-2.5">
        <Field label="组名称" required>
          <Input value={name} onChange={(event) => setName(event.target.value)} maxLength={64} autoFocus />
        </Field>
        <div className="grid gap-2.5 sm:grid-cols-2">
          <Field label="存储配额（GB）" hint="0 表示不限">
            <Input value={quotaGb} onChange={(event) => setQuotaGb(event.target.value.replace(/[^\d]/g, ''))} inputMode="numeric" />
          </Field>
          <Field label="并发任务上限" hint="1-64">
            <Input
              value={maxConcurrent}
              onChange={(event) => setMaxConcurrent(event.target.value.replace(/[^\d]/g, ''))}
              inputMode="numeric"
            />
          </Field>
        </div>
        <Switch checked={canUseIptv} onChange={setCanUseIptv} label="允许使用 IPTV" />
        <Switch checked={canUseProxy} onChange={setCanUseProxy} label="允许使用自定义代理" />
        <Switch checked={isDefault} onChange={setIsDefault} label="设为默认分组" description="新注册用户将自动加入" />
        {createGroup.isError ? (
          <p className="text-[11px] text-[var(--status-recording)]">
            {createGroup.error instanceof Error ? createGroup.error.message : '创建失败'}
          </p>
        ) : null}
      </div>
    </Modal>
  );
}

/* -------------------------------------------------------------------------- */
/* Tasks monitoring tab                                                     */
/* -------------------------------------------------------------------------- */

function AdminTasksTab() {
  const [statusFilter, setStatusFilter] = useState<TaskRecord['status'] | ''>('');
  const tasks = useAdminTasks(statusFilter === '' ? {} : { status: statusFilter });
  const stopTask = useAdminStopTask();

  const list = tasks.data ?? [];

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-1.5">
        <Select
          value={statusFilter}
          onChange={(event) => setStatusFilter(event.target.value as TaskRecord['status'] | '')}
          options={[
            { value: '', label: '全部状态' },
            { value: 'running', label: '录制中' },
            { value: 'queued', label: '排队中' },
            { value: 'muxing', label: '合并中' },
            { value: 'completed', label: '已完成' },
            { value: 'failed', label: '失败' },
            { value: 'cancelled', label: '已取消' },
          ]}
          className="!h-8 !w-[120px] !text-[12px]"
        />
        <span className="text-[10px] text-[var(--text-muted)]">全站 {list.length} 个任务</span>
        <Button
          size="sm"
          variant="ghost"
          icon={<RefreshCw size={12} />}
          className="ml-auto"
          loading={tasks.isFetching}
          onClick={() => void tasks.refetch()}
        >
          刷新
        </Button>
      </div>

      <div className="overflow-x-auto rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
        <table className="w-full min-w-[680px] border-collapse">
          <thead>
            <tr className="border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)]">
              {['任务', '状态', '进度', '速率', '创建时间', ''].map((label) => (
                <th
                  key={label}
                  scope="col"
                  className="px-2 py-1.5 text-left text-[10px] font-medium uppercase tracking-[0.08em] text-[var(--text-muted)]"
                >
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {list.map((task) => (
              <tr
                key={task.id}
                className="border-b border-[var(--border-subtle)] last:border-b-0 hover:bg-[var(--bg-canvas)]"
              >
                <td className="max-w-[260px] px-2 py-2">
                  <p className="truncate text-[12px] text-[var(--text-primary)]">
                    {taskDisplayTitle(task.title, task.url)}
                  </p>
                  <p className="truncate text-[10px] text-[var(--text-muted)]">用户 {task.userId}</p>
                </td>
                <td className="px-2 py-2">
                  <TaskStatusPill status={task.status} />
                </td>
                <td className="px-2 py-2">
                  <ProgressBar value={task.progress} size={4} className="w-[84px]" showValue />
                </td>
                <td className="px-2 py-2 text-[11px] tabular-nums text-[var(--text-secondary)]">
                  {formatSpeed(task.speedBytesPerSecond)}
                </td>
                <td className="px-2 py-2 text-[10px] text-[var(--text-muted)]">
                  {formatDateTime(task.createdAt)}
                </td>
                <td className="px-2 py-2 text-right">
                  {task.status === 'running' || task.status === 'queued' || task.status === 'muxing' ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      icon={<Pause size={11} />}
                      loading={stopTask.isPending && stopTask.variables === task.id}
                      onClick={() => void stopTask.mutateAsync(task.id)}
                      className="hover:text-[var(--status-recording)]"
                    >
                      强制停止
                    </Button>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {list.length === 0 ? (
          <p className="px-3 py-6 text-center text-[11px] text-[var(--text-muted)]">没有任务</p>
        ) : null}
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Settings + audit tab                                                     */
/* -------------------------------------------------------------------------- */

function SettingsTab() {
  const settings = useSystemSettings();
  const update = useUpdateSystemSettings();
  const [draft, setDraft] = useState<SystemSettings | null>(null);
  const current = draft ?? settings.data ?? null;

  const [auditAction, setAuditAction] = useState('');
  const audit = useAuditLogs(auditAction === '' ? { limit: 100 } : { action: auditAction, limit: 100 });

  const patch = (next: Partial<SystemSettings>): void => {
    setDraft({ ...(current as SystemSettings), ...next });
  };

  const save = (): void => {
    if (current === null) return;
    void update.mutateAsync(current).then(() => setDraft(null));
  };

  const dirty = draft !== null;

  return (
    <div className="grid gap-2 lg:grid-cols-2">
      {/* Settings ---------------------------------------------------- */}
      <Card className="gap-2.5">
        <CardHeader
          title="系统设置"
          description="影响全站的调度、限速与注册策略"
          icon={<ShieldCheck size={14} />}
          actions={
            <>
              {dirty ? (
                <Button size="sm" variant="ghost" onClick={() => setDraft(null)}>
                  放弃
                </Button>
              ) : null}
              <Button size="sm" variant="primary" disabled={!dirty} loading={update.isPending} onClick={save}>
                保存
              </Button>
            </>
          }
        />

        {current === null ? (
          <p className="py-4 text-[11px] text-[var(--text-muted)]">正在加载系统设置…</p>
        ) : (
          <div className="flex flex-col gap-2.5">
            <Switch
              checked={current.registrationRequiresApproval}
              onChange={(checked) => patch({ registrationRequiresApproval: checked })}
              label="注册需要管理员审核"
              description="关闭后新用户注册即可直接登录"
            />
            <Switch
              checked={current.urlMaskingEnabled}
              onChange={(checked) => patch({ urlMaskingEnabled: checked })}
              label="URL 敏感参数脱敏"
              description="日志与界面中隐藏 token / key / password 等参数"
            />
            <Switch
              checked={current.iptvEnabled}
              onChange={(checked) => patch({ iptvEnabled: checked })}
              label="启用 IPTV 功能"
              description="关闭后用户将无法访问直播与频道"
            />
            <Switch
              checked={current.iptvAllowPrivateProxy}
              onChange={(checked) => patch({ iptvAllowPrivateProxy: checked })}
              label="允许 IPTV 代理指向内网地址"
              description="存在 SSRF 风险，仅在完全可信的部署中开启"
            />

            <div className="grid grid-cols-2 gap-2">
              <Field label="全局限速（kbps）" hint="0 = 不限">
                <Input
                  value={String(current.globalSpeedLimitKbps)}
                  onChange={(event) =>
                    patch({ globalSpeedLimitKbps: Number.parseInt(event.target.value.replace(/[^\d]/g, ''), 10) || 0 })
                  }
                  inputMode="numeric"
                  className="!h-7 !text-[11px]"
                />
              </Field>
              <Field label="单用户限速（kbps）" hint="0 = 不限">
                <Input
                  value={String(current.downloadSpeedLimitKbps)}
                  onChange={(event) =>
                    patch({
                      downloadSpeedLimitKbps: Number.parseInt(event.target.value.replace(/[^\d]/g, ''), 10) || 0,
                    })
                  }
                  inputMode="numeric"
                  className="!h-7 !text-[11px]"
                />
              </Field>
              <Field label="默认并发上限">
                <Input
                  value={String(current.defaultMaxConcurrentTasks)}
                  onChange={(event) =>
                    patch({
                      defaultMaxConcurrentTasks: Math.min(
                        64,
                        Math.max(1, Number.parseInt(event.target.value.replace(/[^\d]/g, ''), 10) || 1),
                      ),
                    })
                  }
                  inputMode="numeric"
                  className="!h-7 !text-[11px]"
                />
              </Field>
              <Field label="默认存储配额（GB）" hint="0 = 不限">
                <Input
                  value={String(Math.round(current.defaultStorageQuotaBytes / (1024 * 1024 * 1024)))}
                  onChange={(event) =>
                    patch({
                      defaultStorageQuotaBytes:
                        (Number.parseInt(event.target.value.replace(/[^\d]/g, ''), 10) || 0) * 1024 * 1024 * 1024,
                    })
                  }
                  inputMode="numeric"
                  className="!h-7 !text-[11px]"
                />
              </Field>
            </div>

            {current.iptvAllowPrivateProxy ? (
              <p className="flex items-start gap-1.5 rounded-[var(--radius-sm)] bg-[var(--status-warning-soft)] px-2 py-1.5 text-[10px] leading-snug text-[var(--status-warning)]">
                <AlertTriangle size={11} className="mt-[1px] shrink-0" />
                IPTV 代理已允许访问内网地址。请确保只有可信用户能创建订阅源。
              </p>
            ) : null}
          </div>
        )}
      </Card>

      {/* Audit log --------------------------------------------------- */}
      <Card className="gap-2">
        <CardHeader
          title="审计日志"
          description="登录、任务、用户与设置的变更记录"
          icon={<Database size={14} />}
          actions={
            <>
              <Select
                value={auditAction}
                onChange={(event) => setAuditAction(event.target.value)}
                options={[
                  { value: '', label: '全部动作' },
                  ...AuditActionSchema.options.map((value) => ({ value, label: value })),
                ]}
                className="!h-7 !w-[140px] !text-[11px]"
              />
              <IconButton
                label="刷新审计日志"
                size="sm"
                loading={audit.isFetching}
                onClick={() => void audit.refetch()}
              >
                <RefreshCw size={12} />
              </IconButton>
            </>
          }
        />

        <div className="max-h-[420px] overflow-y-auto rounded-[var(--radius-md)] border border-[var(--border-subtle)]">
          {audit.isPending ? (
            <p className="px-3 py-6 text-center text-[11px] text-[var(--text-muted)]">正在加载审计日志…</p>
          ) : (audit.data ?? []).length === 0 ? (
            <p className="px-3 py-6 text-center text-[11px] text-[var(--text-muted)]">没有审计记录</p>
          ) : (
            <ul className="divide-y divide-[var(--border-subtle)]">
              {(audit.data ?? []).map((log: AuditLog) => (
                <li key={log.id} className="flex items-start gap-2 px-2.5 py-1.5">
                  <Badge tone={log.success === false ? 'recording' : 'neutral'} className="mt-[2px] shrink-0">
                    {log.action}
                  </Badge>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[11px] text-[var(--text-secondary)]">
                      {log.username ?? '系统'}
                      {log.targetType !== null && log.targetType !== undefined ? ` → ${log.targetType}` : ''}
                    </p>
                    <p className="truncate text-[10px] text-[var(--text-muted)]">
                      {formatDateTime(log.createdAt)}
                      {log.ipAddress !== null && log.ipAddress !== undefined ? ` · ${log.ipAddress}` : ''}
                    </p>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </Card>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Page                                                                     */
/* -------------------------------------------------------------------------- */

export function AdminPage(): React.JSX.Element {
  const [searchParams, setSearchParams] = useSearchParams();
  const tab = ALL_TABS.find((item) => item.id === searchParams.get('tab'))?.id ?? 'users';
  const stats = useAdminStats();
  const pending = usePendingUsers();

  const data = stats.data;
  const pendingCount = data?.pendingApprovals ?? pending.data?.length ?? 0;

  const storageRatio =
    data !== undefined && data.totalStorageQuotaBytes > 0
      ? Math.min(100, (data.totalStorageUsedBytes / data.totalStorageQuotaBytes) * 100)
      : undefined;

  return (
    <div className="flex flex-col gap-3 px-3 py-3 md:px-5 md:py-4">
      <header className="flex flex-wrap items-center gap-2">
        <div className="min-w-0">
          <h1 className="text-[15px] font-semibold tracking-[-0.01em] text-[var(--text-primary)]">系统管理</h1>
          <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
            用户、配额、IPTV 权限、全站任务与系统设置
          </p>
        </div>
        <div className="ml-auto flex items-center gap-1.5">
          <div className="hidden sm:block">
            <ThemeToggle />
          </div>
          <Button
            size="sm"
            variant="ghost"
            icon={<RefreshCw size={12} />}
            loading={stats.isFetching}
            onClick={() => void stats.refetch()}
          >
            刷新
          </Button>
        </div>
      </header>

      {/* KPI cards --------------------------------------------------- */}
      <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
        <KpiCard
          label="用户总数"
          value={String(data?.totalUsers ?? '—')}
          hint={`${data?.activeUsers ?? 0} 个在用账号`}
          icon={<UsersIcon size={13} />}
          tone="accent"
        />
        <KpiCard
          label="活跃任务"
          value={String(data?.activeTasks ?? '—')}
          hint={`排队 ${data?.queuedTasks ?? 0} · 完成 ${data?.completedTasks ?? 0}`}
          icon={<Activity size={13} />}
          tone={data !== undefined && data.activeTasks > 0 ? 'success' : 'info'}
        />
        <KpiCard
          label="存储占用"
          value={data === undefined ? '—' : formatBytes(data.totalStorageUsedBytes)}
          hint={
            data === undefined
              ? undefined
              : data.totalStorageQuotaBytes > 0
                ? `配额 ${formatBytes(data.totalStorageQuotaBytes)}`
                : '不限配额'
          }
          icon={<HardDrive size={13} />}
          tone={storageRatio !== undefined && storageRatio > 90 ? 'recording' : 'accent'}
          progress={storageRatio}
        />
        <KpiCard
          label="待审核"
          value={String(pendingCount)}
          hint={pendingCount > 0 ? '有待处理的注册申请' : '暂无待审核申请'}
          icon={<ClipboardList size={13} />}
          tone={pendingCount > 0 ? 'warning' : 'success'}
        />
      </div>

      {/* Tabs -------------------------------------------------------- */}
      <div className="sf-scroll-thin flex items-center gap-0.5 overflow-x-auto overflow-y-hidden border-b border-[var(--border-subtle)]">
        {ALL_TABS.map((item) => {
          const Icon = item.icon;
          const active = tab === item.id;
          const badge = item.id === 'pending' && pendingCount > 0 ? pendingCount : null;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setSearchParams((current) => {
                const next = new URLSearchParams(current);
                next.set('tab', item.id);
                return next;
              })}
              aria-current={active ? 'page' : undefined}
              className={cn(
                'relative flex shrink-0 items-center gap-1.5 px-2.5 py-2 text-[12px] transition-colors',
                active
                  ? 'font-medium text-[var(--accent-primary)]'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
              )}
            >
              <Icon size={13} />
              {item.label}
              {badge !== null ? (
                <span className="rounded-[var(--radius-pill)] bg-[var(--status-warning-soft)] px-1 text-[9px] font-semibold tabular-nums text-[var(--status-warning)]">
                  {badge}
                </span>
              ) : null}
              {active ? (
                <span className="absolute inset-x-1 bottom-0 h-[2px] rounded-full bg-[var(--accent-primary)]" />
              ) : null}
            </button>
          );
        })}
      </div>

      {tab === 'users' ? <UsersTab /> : null}
      {tab === 'pending' ? <PendingTab /> : null}
      {tab === 'groups' ? <GroupsTab /> : null}
      {tab === 'iptv' ? <AdminIptvSourcesTab /> : null}
      {tab === 'tasks' ? <AdminTasksTab /> : null}
      {tab === 'files' ? <AdminStorageTab /> : null}
      {tab === 'settings' ? <SettingsTab /> : null}
    </div>
  );
}
