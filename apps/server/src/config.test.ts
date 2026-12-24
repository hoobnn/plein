import { describe, expect, it } from 'vite-plus/test'
import { loadConfig } from './config'

describe('loadConfig', () => {
  it('本机默认免登录、可用智能体；监听非本机地址时默认要求登录并关闭智能体', () => {
    expect(loadConfig({})).toMatchObject({
      host: '127.0.0.1',
      auth: 'none',
      agent: true,
      mcp: true,
    })
    expect(loadConfig({ PLEIN_HOST: '0.0.0.0' })).toMatchObject({
      auth: 'password',
      agent: false,
      mcp: false,
    })
    // 显式免登录也能对外，但智能体只看是否免登录
    expect(loadConfig({ PLEIN_HOST: '0.0.0.0', PLEIN_AUTH: 'none' }).agent).toBe(true)
    expect(loadConfig({ PLEIN_AGENT: '0' }).agent).toBe(false)
  })

  it('把有限的上传和任务上限交给存储与队列，保留已有默认和单位', () => {
    expect(loadConfig({})).toMatchObject({ maxUpload: 2048 * 1024 * 1024, maxJobs: 12 })
    expect(loadConfig({ PLEIN_MAX_UPLOAD_MB: '0.25', PLEIN_MAX_JOBS: '2' })).toMatchObject({
      maxUpload: 262144,
      maxJobs: 2,
    })
    expect(loadConfig({ PLEIN_MAX_UPLOAD_MB: '0', PLEIN_MAX_JOBS: '0' })).toMatchObject({
      maxUpload: 0,
      maxJobs: 12,
    })
    expect(loadConfig({ PLEIN_MAX_JOBS: '-2' }).maxJobs).toBe(1)
    expect(loadConfig({ PLEIN_MAX_JOBS: 'invalid' }).maxJobs).toBe(12)
    for (const value of ['NaN', 'Infinity', '1e308']) {
      expect(() => loadConfig({ PLEIN_MAX_UPLOAD_MB: value })).toThrow(/PLEIN_MAX_UPLOAD_MB/)
    }
    expect(() => loadConfig({ PLEIN_MAX_JOBS: 'Infinity' })).toThrow(/PLEIN_MAX_JOBS/)
  })

  it('端口或认证方式不合法时启动失败', () => {
    expect(() => loadConfig({ PLEIN_PORT: 'abc' })).toThrow(/PLEIN_PORT/)
    expect(() => loadConfig({ PLEIN_PORT: '70000' })).toThrow(/PLEIN_PORT/)
    expect(() => loadConfig({ PLEIN_AUTH: 'token' })).toThrow(/PLEIN_AUTH/)
  })
})
