/**
 * `IptvSourceDialog` — create / edit an IPTV subscription source.
 *
 * Used from both the IPTV page (admin quick action) and the admin
 * "IPTV 订阅源" tab. Creating a source can optionally trigger an immediate
 * channel sync so the channel list fills as soon as the dialog closes.
 */

import { useEffect, useMemo, useState } from 'react';
import type { IptvSource, IptvSourceType } from '@m3u8-studio/shared';

import { useRefreshIptvSource } from '@/hooks/queries';
import { useCreateIptvSource, useUpdateIptvSource } from '@/hooks/queries';
import { Button } from '@/components/ui/Button';
import { Checkbox, Field, Input, Select, Switch } from '@/components/ui/Form';
import { Modal } from '@/components/ui/Overlay';
import { toast } from '@/stores/uiStore';

export interface IptvSourceDialogProps {
  open: boolean;
  onClose: () => void;
  /** `null` / `undefined` = create mode; otherwise edit. */
  source?: IptvSource | null;
  /** Optional callback after a successful create. */
  onCreated?: (source: IptvSource) => void;
}

const TYPE_OPTIONS: ReadonlyArray<{ value: IptvSourceType; label: string }> = [
  { value: 'm3u', label: 'M3U / M3U8 播放列表' },
  { value: 'txt', label: 'TXT（名称,地址 每行一个）' },
  { value: 'xtream', label: 'Xtream Codes API' },
];

export function IptvSourceDialog({ open, onClose, source, onCreated }: IptvSourceDialogProps): React.JSX.Element {
  const isEdit = source != null;
  const createSource = useCreateIptvSource();
  const updateSource = useUpdateIptvSource();
  const refreshSource = useRefreshIptvSource();

  const [name, setName] = useState('');
  const [type, setType] = useState<IptvSourceType>('m3u');
  const [url, setUrl] = useState('');
  const [description, setDescription] = useState('');
  const [customProxy, setCustomProxy] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [syncInterval, setSyncInterval] = useState('0');
  const [isEnabled, setIsEnabled] = useState(true);
  const [syncNow, setSyncNow] = useState(true);

  // Re-seed whenever the dialog opens for a (different) source.
  useEffect(() => {
    if (!open) return;
    setName(source?.name ?? '');
    setType(source?.type ?? 'm3u');
    setUrl(source?.url ?? '');
    setDescription(source?.description ?? '');
    setCustomProxy(source?.customProxy ?? '');
    setUsername('');
    setPassword('');
    setSyncInterval(String(source?.syncIntervalMinutes ?? 0));
    setIsEnabled(source?.isEnabled ?? true);
    setSyncNow(!isEdit);
  }, [open, source, isEdit]);

  const pending = createSource.isPending || updateSource.isPending;
  const error = createSource.isError
    ? createSource.error
    : updateSource.isError
      ? updateSource.error
      : null;

  const urlRequired = type !== 'xtream';
  const canSubmit =
    name.trim().length > 0 &&
    (!urlRequired || url.trim().length > 0) &&
    (type !== 'xtream' || (username.trim().length > 0 && password.length > 0));

  const submit = async (): Promise<void> => {
    const base = {
      name: name.trim(),
      type,
      description: description.trim() === '' ? null : description.trim(),
      customProxy: customProxy.trim() === '' ? null : customProxy.trim(),
      isEnabled,
      syncIntervalMinutes: Math.max(0, Math.min(1440, Number.parseInt(syncInterval, 10) || 0)),
      ...(url.trim() === '' ? {} : { url: url.trim() }),
      ...(type === 'xtream' ? { username: username.trim(), password } : {}),
    };

    try {
      if (isEdit && source != null) {
        await updateSource.mutateAsync({ id: source.id, body: base });
        toast.success('订阅源已更新', base.name);
      } else {
        const created = await createSource.mutateAsync(base);
        toast.success('订阅源已创建', base.name);
        onCreated?.(created);
        if (syncNow && created.url != null) {
          try {
            await refreshSource.mutateAsync(created.id);
            toast.success('频道同步完成', base.name);
          } catch (syncError) {
            toast.warning(
              '订阅源已创建，但同步失败',
              syncError instanceof Error ? syncError.message : '请稍后手动同步',
            );
          }
        }
      }
      onClose();
    } catch {
      /* surfaced inline via `error` */
    }
  };

  const proxyHint = useMemo(
    () => '可选，形如 http://127.0.0.1:7890 或 socks5://host:port，用于拉取播放列表',
    [],
  );

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={isEdit ? '编辑订阅源' : '新增订阅源'}
      description={isEdit ? '修改名称、地址或同步设置' : '添加一个 M3U / TXT / Xtream 订阅源'}
      size="md"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={pending}>
            取消
          </Button>
          <Button variant="primary" loading={pending} disabled={!canSubmit} onClick={() => void submit()}>
            {isEdit ? '保存' : '创建'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-2.5">
        <Field label="名称" required>
          <Input value={name} onChange={(event) => setName(event.target.value)} maxLength={64} autoFocus placeholder="例如：央视直播源" />
        </Field>

        <div className="grid gap-2.5 sm:grid-cols-2">
          <Field label="类型">
            <Select
              value={type}
              onChange={(event) => setType(event.target.value as IptvSourceType)}
              options={TYPE_OPTIONS.map((option) => ({ value: option.value, label: option.label }))}
            />
          </Field>
          <Field label="自动同步间隔（分钟）" hint="0 = 不自动同步">
            <Input
              value={syncInterval}
              onChange={(event) => setSyncInterval(event.target.value.replace(/[^\d]/g, ''))}
              inputMode="numeric"
              placeholder="0"
            />
          </Field>
        </div>

        <Field
          label={type === 'xtream' ? '基础地址（Xtream API URL）' : '订阅地址'}
          required={urlRequired}
          hint={urlRequired ? 'http(s) 的 M3U/TXT 播放列表地址' : '形如 http://host:port'}
        >
          <Input value={url} onChange={(event) => setUrl(event.target.value)} placeholder="https://example.com/playlist.m3u" mono spellCheck={false} />
        </Field>

        {type === 'xtream' ? (
          <div className="grid gap-2.5 sm:grid-cols-2">
            <Field label="用户名" required>
              <Input value={username} onChange={(event) => setUsername(event.target.value)} maxLength={128} />
            </Field>
            <Field label="密码" required>
              <Input type="password" value={password} onChange={(event) => setPassword(event.target.value)} maxLength={128} />
            </Field>
          </div>
        ) : null}

        <Field label="描述">
          <Input value={description} onChange={(event) => setDescription(event.target.value)} placeholder="可选" maxLength={500} />
        </Field>

        <Field label="自定义代理" hint={proxyHint}>
          <Input value={customProxy} onChange={(event) => setCustomProxy(event.target.value)} placeholder="可选" mono spellCheck={false} />
        </Field>

        <Switch checked={isEnabled} onChange={setIsEnabled} label="启用此订阅源" />

        {!isEdit ? (
          <Checkbox checked={syncNow} onChange={setSyncNow} label="创建后立即同步频道" />
        ) : null}

        {error !== null ? (
          <p className="text-[11px] text-[var(--status-recording)]">
            {error instanceof Error ? error.message : '保存失败'}
          </p>
        ) : null}
      </div>
    </Modal>
  );
}
