/**
 * `ChangePasswordDialog` — self-service password change.
 *
 * Posts to `POST /api/auth/change-password` with the current password, the new
 * password and a confirmation. The server verifies the current password and
 * re-hashes; we never keep the plaintext around.
 */

import { useEffect, useState } from 'react';

import { useChangePassword } from '@/hooks/queries';
import { Button } from '@/components/ui/Button';
import { Field, Input } from '@/components/ui/Form';
import { Modal } from '@/components/ui/Overlay';
import { toast } from '@/stores/uiStore';
import { useAuthStore } from '@/stores/authStore';

export interface ChangePasswordDialogProps {
  open: boolean;
  onClose: () => void;
}

export function ChangePasswordDialog({ open, onClose }: ChangePasswordDialogProps): React.JSX.Element {
  const changePassword = useChangePassword();
  const logout = useAuthStore((state) => state.logout);
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setCurrent('');
      setNext('');
      setConfirm('');
      setError(null);
    }
  }, [open]);

  const submit = async (): Promise<void> => {
    setError(null);
    if (next.length < 8) {
      setError('新密码至少 8 位');
      return;
    }
    if (new TextEncoder().encode(next).length > 72) {
      setError('新密码不能超过 72 个 UTF-8 字节');
      return;
    }
    if (next !== confirm) {
      setError('两次输入的新密码不一致');
      return;
    }
    try {
      await changePassword.mutateAsync({ currentPassword: current, newPassword: next });
      setCurrent('');
      setNext('');
      setConfirm('');
      toast.success('密码已修改', '请使用新密码重新登录');
      onClose();
      await logout();
    } catch (err) {
      setError(err instanceof Error ? err.message : '修改失败');
    }
  };

  return (
    <Modal
      open={open}
      onClose={() => { if (!changePassword.isPending) onClose(); }}
      title="修改密码"
      description="请输入当前密码以验证身份"
      size="sm"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={changePassword.isPending}>
            取消
          </Button>
          <Button
            variant="primary"
            loading={changePassword.isPending}
            disabled={current.length === 0 || next.length < 8 || confirm.length === 0}
            onClick={() => void submit()}
          >
            确认修改
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-2.5">
        <Field label="当前密码" htmlFor="current-password" required>
          <Input id="current-password" type="password" value={current} onChange={(event) => setCurrent(event.target.value)} maxLength={128} autoFocus autoComplete="current-password" />
        </Field>
        <Field label="新密码" htmlFor="new-password" required hint="至少 8 位，最多 72 个 UTF-8 字节">
          <Input id="new-password" type="password" value={next} onChange={(event) => setNext(event.target.value)} maxLength={72} autoComplete="new-password" />
        </Field>
        <Field label="确认新密码" htmlFor="confirm-password" required>
          <Input id="confirm-password" type="password" value={confirm} onChange={(event) => setConfirm(event.target.value)} maxLength={72} autoComplete="new-password" />
        </Field>
        {error !== null ? <p role="alert" className="text-[11px] text-[var(--status-recording)]">{error}</p> : null}
      </div>
    </Modal>
  );
}
