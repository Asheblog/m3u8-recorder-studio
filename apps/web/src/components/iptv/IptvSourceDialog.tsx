/**
 * `IptvSourceDialog` — create / edit an IPTV subscription source.
 *
 * Used from both the IPTV page (admin quick action) and the admin
 * "IPTV 订阅源" tab. Creating a source can optionally trigger an immediate
 * channel sync so the channel list fills as soon as the dialog closes.
 */

import { useEffect, useState } from 'react';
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
    setIsEnabled(source?.isEnabled ?? true);
    setSyncNow(!isEdit);
  }, [open, source, isEdit]);

  const pending = createSource.isPending || updateSource.isPending || refreshSource.isPending;
  const error = createSource.isError
    ? createSource.error
    : updateSource.isError
      ? updateSource.error
      : null;

  const canSubmit =
    name.trim().length > 0 &&
    url.trim().length > 0 &&
    (type !== 'xtream' || isEdit || (username.trim().length > 0 && password.length > 0));

  const submit = async (): Promise<void> => {
    const base = {
      name: name.trim(),
      description: description.trim() === '' ? null : description.trim(),
      customProxy: customProxy.trim() === '' ? null : customProxy.trim(),
      isEnabled,
      url: url.trim(),
      ...(type === 'xtream' && username.trim() !== '' ? { username: username.trim() } : {}),
      ...(type === 'xtream' && password !== '' ? { password } : {}),
    };

    try {
      const saved = source == null
        ? await createSource.mutateAsync({ ...base, type, syncIntervalMinutes: 0 })
        : await updateSource.mutateAsync({ id: source.id, body: base });
      toast.success(isEdit ? '订阅源已更新' : '订阅源已创建', base.name);
      if (!isEdit) onCreated?.(saved);
      if (syncNow && saved.isEnabled) {
        try {
          await refreshSource.mutateAsync(saved.id);
          toast.success('频道同步完成', base.name);
        } catch (syncError) {
          toast.warning('订阅源已保存，但同步失败', syncError instanceof Error ? syncError.message : undefined);
        }
      }
      onClose();
    } catch {
      /* surfaced inline via `error` */
    }
  };

  return (
    <Modal
      open={open}
      onClose={() => { if (!pending) onClose(); }}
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

        <Field label="类型">
          <Select value={type} disabled={isEdit} onChange={(event) => setType(event.target.value as IptvSourceType)} options={TYPE_OPTIONS} />
        </Field>

        <Field
          label={type === 'xtream' ? '基础地址（Xtream API URL）' : '订阅地址'}
          required
          hint={type === 'xtream' ? '形如 https://host:port' : 'HTTP 或 HTTPS 播放列表地址'}
        >
          <Input value={url} onChange={(event) => setUrl(event.target.value)} placeholder="https://example.com/playlist.m3u" mono spellCheck={false} />
        </Field>

        {type === 'xtream' ? (
          <div className="grid gap-2.5 sm:grid-cols-2">
            <Field label="用户名" required={!isEdit} hint={isEdit ? '留空保留现有用户名' : undefined}>
              <Input value={username} onChange={(event) => setUsername(event.target.value)} maxLength={128} />
            </Field>
            <Field label="密码" required={!isEdit} hint={isEdit ? '留空保留现有密码' : undefined}>
              <Input type="password" value={password} onChange={(event) => setPassword(event.target.value)} maxLength={128} />
            </Field>
          </div>
        ) : null}

        <Field label="描述">
          <Input value={description} onChange={(event) => setDescription(event.target.value)} placeholder="可选" maxLength={500} />
        </Field>

        <Field label="同步代理" hint="需支持 CONNECT 的 HTTP(S) 代理；留空直接同步">
          <Input type="password" value={customProxy} onChange={(event) => setCustomProxy(event.target.value)} autoComplete="off" maxLength={512} placeholder="https://proxy.example.com:8443" />
        </Field>

        <Switch checked={isEnabled} onChange={setIsEnabled} label="启用此订阅源" />

        <Checkbox checked={syncNow && isEnabled} disabled={!isEnabled} onChange={setSyncNow} label={isEdit ? '保存后立即同步频道' : '创建后立即同步频道'} />

        {error !== null ? (
          <p className="text-[11px] text-[var(--status-recording)]">
            {error instanceof Error ? error.message : '保存失败'}
          </p>
        ) : null}
      </div>
    </Modal>
  );
}
