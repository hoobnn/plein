import { type FormEvent, useEffect, useId, useRef, useState } from 'react'
import { api, ApiError } from '../api/client'
import { useSession } from '../stores/session'
import { Button } from '../ui/Button'
import { Input } from '../ui/Input'

/** 登录；还没有账号时创建所有者账号 */
export function Login({ setup }: { setup: boolean }) {
  const refresh = useSession((s) => s.refresh)
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [shown, setShown] = useState(false)
  const pending = useRef(false)
  const passwordInput = useRef<HTMLInputElement>(null)
  const field = useId()
  // 提交时输入框会禁用并丢掉焦点；失败后回到密码，改完可以直接回车
  useEffect(() => {
    if (error && !busy) passwordInput.current?.select()
  }, [error, busy])

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (pending.current) return
    pending.current = true
    setBusy(true)
    setError(null)
    try {
      if (setup) await api.setup({ name: name || email.split('@')[0]!, email, password })
      else await api.login({ email, password })
      await refresh()
    } catch (err) {
      setError(
        setup
          ? `创建失败：${(err as Error).message}`
          : err instanceof ApiError && err.status === 401
            ? '邮箱或密码不正确'
            : `登录失败：${(err as Error).message}`,
      )
    } finally {
      pending.current = false
      setBusy(false)
    }
  }

  return (
    <div className="flex h-full items-center justify-center p-4">
      <form
        onSubmit={submit}
        aria-busy={busy}
        className="ui-dialog flex max-h-full w-full max-w-sm flex-col gap-group overflow-y-auto rounded-2xl bg-surface p-section shadow-3 ring-1 ring-line"
      >
        <header className="flex flex-col gap-related">
          <span className="plein-logo size-9" aria-hidden="true" />
          <h1 className="text-xl font-semibold">{setup ? '创建所有者账号' : '登录 Plein'}</h1>
          <p className="ui-note text-ink-muted">
            {setup
              ? '这台 Plein 还没有账号。创建后，只有你能访问这里的画布和素材。'
              : '这台 Plein 需要登录才能访问。'}
          </p>
        </header>
        <div className="flex flex-col gap-block">
          {setup && (
            <div className="ui-field">
              <label className="ui-label" htmlFor={`${field}-name`}>
                名字（可选）
              </label>
              <Input
                id={`${field}-name`}
                density="lg"
                className="w-full"
                autoComplete="name"
                disabled={busy}
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </div>
          )}
          <div className="ui-field">
            <label className="ui-label" htmlFor={`${field}-email`}>
              邮箱
            </label>
            <Input
              id={`${field}-email`}
              // oxlint-disable-next-line jsx-a11y/no-autofocus -- 登录页只有这一件事
              autoFocus
              density="lg"
              className="w-full"
              type="email"
              required
              autoComplete="email"
              disabled={busy}
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </div>
          <div className="ui-field">
            <label className="ui-label" htmlFor={`${field}-password`}>
              {setup ? '密码（至少 8 位）' : '密码'}
            </label>
            <div className="flex items-center gap-tight">
              <Input
                id={`${field}-password`}
                ref={passwordInput}
                density="lg"
                className="min-w-0 flex-1"
                type={shown ? 'text' : 'password'}
                required
                minLength={8}
                autoComplete={setup ? 'new-password' : 'current-password'}
                disabled={busy}
                value={password}
                aria-describedby={error ? `${field}-error` : undefined}
                onChange={(e) => setPassword(e.target.value)}
              />
              <Button
                variant="quiet"
                aria-pressed={shown}
                title={shown ? '隐藏输入的内容' : '显示输入的内容'}
                onClick={() => setShown(!shown)}
              >
                {shown ? '隐藏' : '显示'}
              </Button>
            </div>
          </div>
        </div>
        {error && (
          <p id={`${field}-error`} role="alert" className="text-sm break-words text-danger">
            {error}
          </p>
        )}
        <Button type="submit" busy={busy} variant="primary" size="lg">
          {busy ? (setup ? '正在创建…' : '正在登录…') : setup ? '创建并进入' : '登录'}
        </Button>
      </form>
    </div>
  )
}
