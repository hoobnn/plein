import { type CreativePreset, type SequenceParams, TRANSITIONS } from '@plein/nodes'
import { PresetSelect } from '../presets/PresetSelect'
import { paceSummary } from '../presets/catalog'
import { Select } from '../../ui/Select'
import { NumberField } from './fields/NumberField'
import { Field, Section, SegBlock, SwitchRow } from './fields/SettingsFields'
import { Volume } from './fields/Volume'

/** 成片的设置：画面、字幕、转场、混音，对所有镜头生效 */
export function FilmSettings({
  params,
  readParams,
  set,
  applyPreset,
}: {
  params: SequenceParams
  readParams(): SequenceParams
  set(key: keyof SequenceParams, value: unknown): void
  applyPreset(p: CreativePreset): void
}) {
  return (
    <>
      <Section title="画面">
        <Field label="画幅">
          <SegBlock
            label="画幅"
            value={params.aspectRatio}
            options={[
              { value: '9:16', label: '竖屏 9:16' },
              { value: '16:9', label: '横屏 16:9' },
            ]}
            onChange={(v) => set('aspectRatio', v)}
          />
        </Field>
        <Field label="分辨率">
          <SegBlock
            label="分辨率"
            value={params.resolution}
            options={[
              { value: '1080p', label: '1080p' },
              { value: '720p', label: '720p' },
            ]}
            onChange={(v) => set('resolution', v)}
          />
        </Field>
      </Section>
      <Section title="字幕">
        <SwitchRow
          label="开启字幕"
          help="关闭后不显示字幕，文字和时间保留"
          checked={params.subtitles}
          onChange={(v) => set('subtitles', v)}
        />
        {params.subtitles && (
          <Field label="字幕渲染">
            <Select
              aria-label="字幕渲染"
              className="w-full"
              value={params.subtitleRender}
              onChange={(value) => set('subtitleRender', value)}
              options={[
                { value: 'static', label: '静态字幕' },
                { value: 'animated', label: '动画字幕' },
                { value: 'none', label: '不烧录，仅随工程导出' },
              ]}
            />
          </Field>
        )}
        {params.subtitles && params.subtitleRender === 'animated' && (
          <Field label="字幕动画">
            <Select
              aria-label="字幕动画"
              className="w-full"
              value={params.subtitleAnimation}
              onChange={(value) => set('subtitleAnimation', value)}
              options={[
                { value: 'fade', label: '淡入淡出' },
                { value: 'pop', label: '弹出' },
              ]}
            />
          </Field>
        )}
        {params.subtitles && (
          <Field label="样式">
            <SegBlock
              label="字幕样式"
              value={params.subtitleStyle}
              options={[
                { value: '常规', label: '常规' },
                { value: '醒目', label: '醒目' },
                { value: '底框', label: '底框' },
              ]}
              onChange={(v) => set('subtitleStyle', v)}
            />
          </Field>
        )}
        <SwitchRow
          label="按语音识别对齐字幕"
          help="需要先在「字幕」中识别对白；导出时不会自动识别"
          checked={params.asrTiming}
          disabled={!params.subtitles}
          onChange={(v) => set('asrTiming', v)}
        />
      </Section>
      <Section title="转场">
        <Field label="预设">
          <PresetSelect
            kind="transition"
            label="全片转场预设"
            placeholder="方式和时长"
            onChange={(p) => {
              if (p) applyPreset(p)
            }}
          />
        </Field>
        <Field label="默认">
          <Select
            aria-label="转场"
            className="w-full"
            value={params.transition}
            options={TRANSITIONS.map((value) => ({ value }))}
            onChange={(v) => set('transition', v)}
          />
        </Field>
        {params.transition !== '无' && (
          <Field label="时长">
            <NumberField
              label="转场时长（秒）"
              value={params.transitionDuration}
              readValue={() => readParams().transitionDuration}
              max={2}
              unit="秒"
              onChange={(v) => set('transitionDuration', Math.max(0.2, v ?? 0.5))}
            />
          </Field>
        )}
      </Section>
      <Section title="剪辑节奏">
        <PresetSelect
          kind="pacing"
          label="全片剪辑节奏"
          placeholder="套用到所有片段"
          onChange={(p) => {
            if (p) applyPreset(p)
          }}
        />
        {params.clips.length > 0 && (
          <p className="text-xs text-ink-muted">{paceSummary(params.clips)}</p>
        )}
        <p className="ui-help">只调整倍速和对白间隔，保留修剪范围。</p>
      </Section>
      <Section title="混音">
        <Volume label="原声" value={params.clipVolume} onChange={(v) => set('clipVolume', v)} />
        <Volume
          label="对白"
          value={params.dialogueVolume}
          onChange={(v) => set('dialogueVolume', v)}
        />
        <Volume label="配乐" value={params.musicVolume} onChange={(v) => set('musicVolume', v)} />
        <Volume label="音效" value={params.sfxVolume} onChange={(v) => set('sfxVolume', v)} />
        <SwitchRow
          label="对白时压低配乐"
          help="有配音的地方，配乐自动降低约 10 dB"
          checked={params.duck}
          onChange={(v) => set('duck', v)}
        />
        <SwitchRow
          label="响度标准化"
          help="成片统一到 -14 LUFS，只在导出时处理"
          checked={params.loudnorm}
          onChange={(v) => set('loudnorm', v)}
        />
      </Section>
    </>
  )
}
