/**
 * 每日报告面板（右缘会话列容器的功能页签 8 号，2026-11-04）。
 *
 * 与选股页签同款模式：SessionRail 竖条按钮激活时原位覆盖对话列，与其余页签互斥；
 * 状态由 SessionRail 写 body[data-dshtrading-report-open]，shell-pad.css 规则 18 隐去对话列内容。
 *
 * - 每日报告：读 zettaranc 技能写的 data/YYYY-MM-DD.json（桥 /reports、/reports/day），视觉沿用每日
 *   HTML 报告（zt-ui.module.css）：活跃市值徽章与走势、持仓卡片、今日选股（留下的写理由，剔除的折叠）、
 *   红利组 B1、入选后表现；点股票卡片切中栏图表；前一天 / 后一天 / 选日期。
 * - 前向检验：桥 /zt/forward-test（技能命令行算）：入选后 5 / 10 日对比同日随机基准、上证与被剔除那组，
 *   样本不够时写明。
 *
 * 只读；报告是规则的机械计算，不构成投资建议（底部小字）。
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  fetchForwardTest,
  fetchReportDay,
  fetchReportDays,
  reportGeneration, type ReportGenerationStatus,
  putHostSelection,
  type ClientForwardGroup,
  type ClientForwardTest,
  type ClientForwardTestResult,
  type ClientReport,
  type ClientReportDay,
  type ClientReportDays,
} from './api.ts'
import type { MarketLocaleKey } from './contract.ts'
import { ReportReplay } from './ReportReplay.tsx'
import { ReportHint } from './ReportHint.tsx'
import { replayChartFocus, historicalReportDate, type ReplayChartFocus, type ReplayChartTarget } from './replay-chart-focus.ts'
import type { GoldObservation, ReplaySignal } from '@dshtrading/api'
import { AmvKline, Bricks, StockHead, addWeekdays, formatPrice, isoDate, pct, reasonTagClass, signClass } from './ZtUi.tsx'
import { fmtCompact, scaleLocaleOf } from './format.ts'
import shared from './tdx-screener-panel.module.css'
import ui from './zt-ui.module.css'

export { pct } from './ZtUi.tsx'

export type ReportTranslate = (key: MarketLocaleKey, params?: Record<string, unknown>) => string

/** 比例（已经是百分数）：56.0% / —。 */
function rate(value: number | null | undefined): string {
  return value === null || value === undefined || !Number.isFinite(value) ? '—' : `${value.toFixed(1)}%`
}

/** 6 位代码 → 600795.SH 形式（点股票切图用）；已带后缀的原样。 */
export function toSymbol(code: string): string {
  if (code.includes('.')) return code
  if (/^(4|8|92)/.test(code)) return `${code}.BJ`
  return /^(5|6|9)/.test(code) ? `${code}.SH` : `${code}.SZ`
}

function open(code: string, name?: string | undefined): void {
  void putHostSelection({ market: code.toUpperCase().endsWith('.HK') ? 'hk' : 'cn', symbol: toSymbol(code), ...(name ? { name } : {}) })
}

function Section({ title, count, hint, children }: { title: string; count?: string | undefined; hint?: string | undefined; children: ReactNode }) {
  return (
    <section>
      <h3 className={`${ui.sectionTitle} ${ui.hintAnchor}`}>{title}{count !== undefined ? <span className={ui.count}>{count}</span> : null}
        {hint ? <ReportHint label={title} text={hint} /> : null}
      </h3>
      {children}
    </section>
  )
}

const AMV_MACD_GUIDE = [ // i18n-allow
  '【0AMV MACD 周期解读】',
  '• 0轴上二次金叉主升：最流畅主升浪，顺势抓主线板块',
  '• 刚过0轴震荡：首次上穿0轴常有反复与假突破，仓位宜克制',
  '• 0轴上死叉警戒：动能衰减，防主升告一段落',
  '• 0轴下修复/空头：水下压制，防守控仓为主',
  '【防半场开香槟】上午盘中冲过 +4% 仅记观察，必须等 14:35 尾盘或收盘守稳且无长上影大幅回吐。',
].join('\n')

function AmvCard({ t, amv, behind }: { t: ReportTranslate; amv: ClientReport['amv']; behind: boolean }) {
  if (!amv?.state) return <div className={`${ui.card} ${ui.empty}`}>{t('report.amvMissing')}</div>
  const bull = amv.state.toUpperCase() === 'BULL'
  const gateBadge = amv.gate_level === 'OPEN'
    ? <span className={`${ui.tag} ${ui.tagBuy}`}>{'闸门开放' /* i18n-allow */}</span>
    : amv.gate_level === 'CAUTION'
      ? <span className={`${ui.tag} ${ui.tagWarn}`}>{'谨慎多头' /* i18n-allow */}</span>
      : amv.gate_level === 'CLOSED'
        ? <span className={`${ui.tag} ${ui.tagSell}`}>{'空头禁推' /* i18n-allow */}</span>
        : null
  const macdCode = amv.macd_phase_code ?? ''
  const macdPhase = amv.macd_phase ?? ''
  const macdCls = macdCode === 'BULL_SECOND_CROSS'
    ? `${ui.tag} ${ui.tagBuy}`
    : macdCode === 'JUST_ABOVE_ZERO' || macdCode === 'ABOVE_ZERO_DEAD_CROSS'
      ? `${ui.tag} ${ui.tagWarn}`
      : macdCode === 'BELOW_ZERO_BEAR'
        ? `${ui.tag} ${ui.tagSell}`
        : ui.tag!
  const techParts: string[] = []
  if (amv.ma10 !== undefined && amv.ma10 !== null && Number.isFinite(amv.ma10)) {
    const label = amv.above_ma10 ? '站上MA10' : 'MA10下方' // i18n-allow
    const dist = amv.dist_ma10_pct !== undefined && amv.dist_ma10_pct !== null ? `(${amv.dist_ma10_pct > 0 ? '+' : ''}${amv.dist_ma10_pct.toFixed(1)}%)` : ''
    techParts.push(`${label}${dist}`)
  }
  if (amv.line_position && amv.line_position !== '数据不足') { // i18n-allow
    techParts.push(`双线:${amv.line_position}`) // i18n-allow
  }
  const hasOverlay = (amv.series ?? []).some(p => p.ma10 !== undefined && p.ma10 > 0)
  return (
    <div className={ui.card} role="group" aria-label={t('report.amvTitle')}>
      <div className={`${ui.amvSummary} ${ui.hintAnchor}`}>
        <span className={`${ui.state} ${bull ? ui.stateBull : ui.stateBear}`}>{bull ? t('report.stateBull') : t('report.stateBear')}</span>
        {gateBadge}
        {macdPhase && macdCode !== 'INSUFFICIENT' ? (
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
            <span className={macdCls}>{`MACD:${macdPhase}` /* i18n-allow */}</span>
            <ReportHint label={'0AMV MACD 周期说明' /* i18n-allow */} text={AMV_MACD_GUIDE} />
          </span>
        ) : null}
        <span>{t('report.amvMeta', { days: amv.days_in_state ?? '—', since: amv.since ?? '—' })} <b className={signClass(amv.pct_chg)}>{pct(amv.pct_chg)}</b></span>
      </div>
      {techParts.length > 0 ? <div className={ui.lead} style={{ margin: 0 }}>{techParts.join(' · ')}</div> : null}
      {amv.series !== undefined && amv.series.length >= 2 ? <AmvKline points={amv.series} /> : null}
      {hasOverlay ? <div className={ui.muted} style={{ fontSize: 11, textAlign: 'right' }}>{'虚蓝=MA10 · 灰=白线 · 橙=黄线' /* i18n-allow */}</div> : null}
      {(amv.warnings ?? []).map((warn, idx) => <div key={idx} className={ui.note}>⚠ {warn}</div>)}
      {behind ? <div className={ui.note}>{t('report.amvBehind')}</div> : null}
    </div>
  )
}

function PenetrationSparkline({ series }: { series: Array<{ date: string; penetration_pct: number }> }) {
  if (series.length < 2) return null
  const width = 260
  const height = 42
  const padX = 4
  const padY = 6
  const vals = series.map(p => p.penetration_pct)
  const lo = Math.min(...vals)
  const hi = Math.max(...vals)
  const span = hi - lo || 0.1
  const step = (width - padX * 2) / (series.length - 1)
  const coords = vals.map((v, i) => [
    padX + i * step,
    height - padY - ((v - lo) / span) * (height - padY * 2),
  ] as const)
  const pts = coords.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ')
  const area = `${coords[0]![0].toFixed(1)},${(height - padY).toFixed(1)} ${pts} ${coords[coords.length - 1]![0].toFixed(1)},${(height - padY).toFixed(1)}`
  const [lx, ly] = coords[coords.length - 1]!
  const first = series[0]!
  const last = series[series.length - 1]!
  return (
    <div style={{ marginTop: 6 }}>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        style={{ width: '100%', height: 42, display: 'block' }}
        preserveAspectRatio="none"
        role="img"
        aria-label={'沪深300 ETF 穿透率走势' /* i18n-allow */}
      >
        <polygon points={area} fill="rgba(59,130,246,0.14)" />
        <polyline fill="none" stroke="#3b82f6" strokeWidth="1.8" points={pts} />
        <circle cx={lx} cy={ly} r="2.8" fill="#3b82f6" />
      </svg>
      <div className={ui.muted} style={{ fontSize: 10.5, display: 'flex', justifyContent: 'space-between' }}>
        <span>{`${first.date.slice(5)} ${first.penetration_pct.toFixed(2)}%`}</span>
        <span>{`${last.date.slice(5)} ${last.penetration_pct.toFixed(2)}%`}</span>
      </div>
    </div>
  )
}

const PENETRATION_GUIDE = [ // i18n-allow
  '【含义】全市场沪深300场内ETF合计规模 ÷ 沪深300自由流通市值（次日出数，看国家队锁仓水位）。',
  '• <2.5% 低位吸筹：前期筹码已吐清，多在磨底，别急盼立刻反转',
  '• 2.5%–3.5% 中性爬坡：托而不举、兜底防崩，缺场外合力时较磨人',
  '• 3.5%–4.5%+ 高位锁仓：底部坐实近临界点火区（924峰值约5.2%）',
  '【用法】重点看近5日方向（连升=净申购兜底，高位连降=逢高兑现降温）；搭配活跃市值转多更可靠。',
].join('\n')

const THERMOMETER_GUIDE = [ // i18n-allow
  '【含义】四大300ETF当日成交额 ÷ 20日均量，判断当天国家队有没有盘中/尾盘动手干预。',
  '• <1.2x 常态波动：自然博弈，盘面信号最真实',
  '• 1.2x–1.5x 温和放量：轻度护盘或做T，先观察',
  '• ≥1.5x 明显干预 / ≥2.0x 重手护盘：警惕“拉权重、砸中小盘”的指数失真',
  '【口诀】温度计爆表+活跃市值空头=只托不举，勿追高；看能否连拉抗砸并带动场外跟进。',
].join('\n')

function ThermometerCard({ thermo, penetration }: {
  thermo: ClientReport['csi300_thermometer']
  penetration: ClientReport['etf_penetration']
}) {
  const hasPen = penetration?.penetration_pct !== undefined && penetration.penetration_pct !== null
  const hasThermo = Boolean(thermo?.status)
  if (!hasPen && !hasThermo) return null

  const badgeClass = thermo?.level === 'HIGH' || thermo?.level === 'ELEVATED'
    ? `${ui.tag} ${ui.tagWarn}`
    : thermo?.level === 'WARM'
      ? `${ui.tag} ${ui.tagSrc}`
      : ui.tag!

  const penBadgeClass = penetration?.level === 'HIGH'
    ? `${ui.tag} ${ui.tagSell}`
    : penetration?.level === 'ELEVATED'
      ? `${ui.tag} ${ui.tagWarn}`
      : penetration?.level === 'NORMAL'
        ? `${ui.tag} ${ui.tagSrc}`
        : `${ui.tag} ${ui.tagBuy}`

  const fmtDelta = (v: number | null | undefined, label: string) =>
    v !== undefined && v !== null ? `${label}${v >= 0 ? '+' : ''}${v.toFixed(2)}pct` : ''

  return (
    <div className={ui.card} style={{ marginTop: 8 }} data-dshtrading-thermometer="">
      {hasPen && penetration ? (
        <div data-dshtrading-etf-penetration="">
          <div className={`${ui.stockHead} ${ui.hintAnchor}`}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
              <span className={ui.stockName} style={{ fontSize: 13 }}>
                {`沪深300 ETF穿透率 (T+1)` /* i18n-allow */}
              </span>
              <ReportHint label={'沪深300 ETF穿透率说明' /* i18n-allow */} text={PENETRATION_GUIDE} />
              {penetration.status ? <span className={penBadgeClass}>{penetration.status}</span> : null}
            </div>
            <span className={ui.px} style={{ fontSize: 15, fontWeight: 700 }}>
              {`${penetration.penetration_pct!.toFixed(2)}%`}
            </span>
          </div>
          <div className={ui.muted} style={{ fontSize: 11, marginTop: 3 }}>
            {[
              penetration.trade_date ? `${penetration.trade_date}` : '',
              fmtDelta(penetration.delta_pct, '日' /* i18n-allow */),
              fmtDelta(penetration.delta_5d_pct, '5日' /* i18n-allow */),
              penetration.benchmark_924_pct ? `924峰值${penetration.benchmark_924_pct.toFixed(1)}%` : '', // i18n-allow
              penetration.etf_total_aum_yi ? `${Math.round(penetration.etf_total_aum_yi)}亿` : '', // i18n-allow
            ].filter(Boolean).join(' · ')}
          </div>
          {penetration.series && penetration.series.length >= 2 ? (
            <PenetrationSparkline series={penetration.series} />
          ) : null}
          {penetration.hint ? (
            <div className={ui.muted} style={{ fontSize: 11.5, marginTop: 4 }}>{penetration.hint}</div>
          ) : null}
        </div>
      ) : null}

      {hasThermo && thermo ? (
        <div style={hasPen ? { marginTop: 8, paddingTop: 8, borderTop: '1px solid rgba(148,163,184,0.18)' } : undefined}>
          <div className={`${ui.stockHead} ${ui.hintAnchor}`}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
              <span className={ui.stockName} style={{ fontSize: 12.5 }}>{'汪汪队量能温度计 (四大300ETF)' /* i18n-allow */}</span>
              <ReportHint label={'汪汪队量能温度计说明' /* i18n-allow */} text={THERMOMETER_GUIDE} />
              <span className={badgeClass}>{thermo.status}</span>
            </div>
            <span className={ui.px} style={{ fontSize: 12 }}>
              {thermo.today_amount_yi !== undefined ? `${thermo.today_amount_yi.toFixed(1)}亿` : '—' /* i18n-allow */}
              {thermo.vol_ratio !== undefined ? ` · ${thermo.vol_ratio.toFixed(2)}x` : ''}
            </span>
          </div>
          {thermo.hint ? <div className={ui.muted} style={{ fontSize: 11.5, marginTop: 2 }}>{thermo.hint}</div> : null}
        </div>
      ) : null}
    </div>
  )
}

function SectorBreadthBlock({ breadth }: { breadth: ClientReport['sector_breadth'] }) {
  const sectors = breadth?.sectors ?? []
  const clusters = breadth?.pick_clusters ?? []
  if (sectors.length === 0 && clusters.length === 0) return null
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 8 }} data-dshtrading-sector-breadth="">
      {clusters.length > 0 ? (
        <div className={ui.tags}>
          {clusters.slice(0, 6).map(c => {
            const br = c.white_above_yellow_ratio !== undefined && c.white_above_yellow_ratio !== null ? ` ${c.white_above_yellow_ratio.toFixed(0)}%` : ''
            const cls = c.tier === '主线板块' ? `${ui.tag} ${ui.tagBuy}` : c.tier === '次主线/轮动' ? `${ui.tag} ${ui.tagSrc}` : ui.tag! // i18n-allow
            return <span key={c.industry_name} className={cls}>{`${c.industry_name} ${c.codes.length}只${br}` /* i18n-allow */}</span>
          })}
        </div>
      ) : null}
      {sectors.length > 0 ? (
        <details className={ui.card} style={{ padding: '6px 10px' }}>
          <summary className={ui.lead} style={{ cursor: 'pointer', margin: 0 }}>
            {`主线板块多头宽度 Top ${Math.min(10, sectors.length)}（点击展开）` /* i18n-allow */}
          </summary>
          <table className={ui.table} style={{ marginTop: 6 }}>
            <thead>
              <tr>
                <th>{'行业' /* i18n-allow */}</th>
                <th>{'多头宽度' /* i18n-allow */}</th>
                <th>{'5日主力' /* i18n-allow */}</th>
                <th>{'中军' /* i18n-allow */}</th>
              </tr>
            </thead>
            <tbody>
              {sectors.slice(0, 10).map(s => (
                <tr key={s.industry_name}>
                  <td>{s.industry_name}</td>
                  <td>{s.white_above_yellow_ratio.toFixed(1)}%</td>
                  <td className={signClass(s.mf_5d_net_yi)}>
                    {s.mf_5d_net_yi !== undefined && s.mf_5d_net_yi !== null ? `${s.mf_5d_net_yi > 0 ? '+' : ''}${s.mf_5d_net_yi.toFixed(1)}亿` : '—' /* i18n-allow */}
                  </td>
                  <td className={ui.muted}>{(s.leaders ?? []).slice(0, 2).map(l => l.name).join('、') || '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      ) : null}
    </div>
  )
}

const observationLabels = {
  noReport: 'observation.noReport',
  noAmounts: 'observation.noAmounts',
  noSignal: 'observation.noSignal',
} as const

function keptCandidatesOf(row: GoldObservation['days'][number] | undefined) {
  return (row?.candidates ?? []).filter(c => c.reportStatus === 'kept')
}

function ObservationCard({ t, data, day }: { t: ReportTranslate; data: GoldObservation; day?: string | undefined }) {
  const today = data.days.find(row => row.date === day)
  const todayKept = keptCandidatesOf(today)
  const first = todayKept[0]
  const horizons = [2, 3] as const
  return (
    <Section title={t('observation.title')} count={t('observation.progress', { done: data.days.length, total: data.target })}
      hint={t('observation.method', { ...data.terms, through: data.quoteThrough })}>
      <div className={ui.card} data-dshtrading-gold-observation="">
        {first ? (
          <>
            <button type="button" className={shared.ghostBtn} onClick={() => { open(first.code, first.name) }}>{first.name} {first.code}</button>
            <div className={ui.tags}>
              <span className={ui.tag}>{t('observation.amount', { amount: fmtCompact(first.amount, scaleLocaleOf(t)) })}</span>
              <span className={ui.tag}>{t('observation.candidates', { count: todayKept.length })}</span>
            </div>
          </>
        ) : today ? (
          <div className={ui.lead}>{t(today.state === 'ranked' ? 'observation.noSignal' : observationLabels[today.state])}</div>
        ) : data.start === null ? <div className={ui.lead}>{t('observation.wait')}</div> : null}
        {data.start !== null && (
          <>
            <table className={ui.table}>
              <thead><tr><th>{t('observation.horizon')}</th><th>{t('observation.top')}</th><th>{t('observation.all')}</th>
                <th>{t('observation.delta')}</th><th>{t('observation.samples')}</th></tr></thead>
              <tbody>{horizons.map(h => {
                const stats = data.metrics[h]
                return <tr key={h}><td>T+{h}</td><td className={signClass(stats.top)}>{pct(stats.top)}</td>
                  <td className={signClass(stats.all)}>{pct(stats.all)}</td>
                  <td className={signClass(stats.delta)}>{stats.delta === null ? '—' : pct(stats.delta).slice(0, -1)}</td><td>{stats.days}</td></tr>
              })}</tbody>
            </table>
            <details>
              <summary className={ui.lead}>{t('observation.daily')}</summary>
              <table className={ui.table}>
                <thead><tr><th>{t('replay.signalDate')}</th><th>{t('observation.top')}</th>
                  <th>{t('observation.dailyPair', { h: 2 })}</th><th>{t('observation.dailyPair', { h: 3 })}</th></tr></thead>
                <tbody>{[...data.days].reverse().map(row => {
                  const stock = keptCandidatesOf(row)[0]
                  return <tr key={row.date}><td>{row.date}</td><td>{stock
                    ? <button type="button" className={shared.ghostBtn} onClick={() => { open(stock.code, stock.name) }}>{stock.name}</button>
                    : t(row.state === 'ranked' ? 'observation.noSignal' : observationLabels[row.state])}</td>
                    {horizons.map(h => {
                      const x = row.outcomes[h]
                      const hint = x.topStatus === 'buyRejected' ? t('observation.cash', { reason: x.reason }) : x.reason
                      return <td key={h} title={hint || undefined}>
                        {x.topStatus === 'quoteMissing' ? t('replay.quoteMissing') : pct(x.top)} / {pct(x.all)}
                      </td>
                    })}</tr>
                })}</tbody>
              </table>
            </details>
          </>
        )}
      </div>
    </Section>
  )
}

export function ReportView({ t, report, published, observation, observationNotice }: {
  t: ReportTranslate
  report: ClientReport
  published?: string | undefined
  observation?: GoldObservation | undefined
  observationNotice?: 'invalid' | undefined
}) {
  const holdings = report.holdings ?? []
  const picks = report.picks ?? []
  const unpublished = report.dsh_sync?.ok === false || (!!report.date && !!report.data_date && isoDate(report.data_date) !== report.date)
  const dropped = report.dropped ?? []
  const dividend = report.dividend?.b1 ?? []
  const dividendTrendFilter = report.dividend?.white_above_yellow === true
  const follow = Object.entries(report.follow_up?.summary ?? {})
  return (
    <>
      <p className={ui.lead}>{t(report.backfilled ? 'report.backfillMeta' : 'report.meta', { data: isoDate(report.data_date), at: report.generated_at ?? '—' })}{published ? ' · ' + t('report.lastPublished', { date: published }) : ''}</p>
      {report.behind_days ? <div className={ui.note}>{t('report.behind', { days: report.behind_days })}</div> : null}

      <AmvCard t={t} amv={report.amv} behind={report.amv_behind === true} />
      <ThermometerCard thermo={report.csi300_thermometer} penetration={report.etf_penetration} />

      <Section title={t('report.holdingsTitle')} count={t('report.countStocks', { count: holdings.length })} hint={t('report.holdingsLead')}>
        {holdings.length === 0 ? <div className={ui.empty}>{t('report.empty')}</div> : (
          <div className={ui.card} style={{ padding: '2px 10px' }}>
            {holdings.map((item) => {
              const today = item.sells_today ?? []
              const earlier = (item.sells ?? []).filter(sell => !today.includes(sell))
              // 分析失败：只写原因，不显示价格和结论（默认值 0 价、无信号不是真的「没有卖出信号」）
              if (item.error) {
                return (
                  <div key={item.code} className={ui.compactRow}>
                    <button type="button" className={ui.compactName} onClick={() => { open(item.code, item.name) }}>{item.name || item.code}</button>
                    <span className={ui.listReason}>{t('report.analyzeFailed', { reason: item.error })}</span>
                  </div>
                )
              }
              // 每只一行：名称（点了切图）、价格涨跌、砖块、今天最要紧的一个标签；点开这一行看加仓 / 放飞 / 卖出 / BOLL
              const headline = today.length > 0
                ? <span className={`${ui.tag} ${ui.tagSell}`}>{today.join(' · ')}</span>
                : item.add_verdict
                  ? <span className={`${ui.tag} ${ui.tagBuy}`}>{item.add_verdict}</span>
                  : item.flyaway ? <span className={`${ui.tag} ${ui.tagWarn}`}>{item.flyaway}</span> : null
              return (
                <details key={item.code} className={ui.compact}>
                  <summary className={ui.compactRow}>
                    <button type="button" className={ui.compactName} onClick={(event) => { event.preventDefault(); open(item.code, item.name) }}>{item.name || item.code}</button>
                    <span className={ui.px}>{item.close !== undefined ? formatPrice(item.close) : '—'} <span className={signClass(item.pct_chg)}>{pct(item.pct_chg)}</span></span>
                    <span className={ui.compactBrick}>{item.brick ?? ''}</span>
                    <span className={ui.compactTag}>{headline}</span>
                  </summary>
                  <Bricks view={item} />
                  <div className={ui.rows}>
                    <div className={ui.row}><span className={ui.k}>{t('zt.label.add')}</span><span className={ui.v}>{item.add_verdict ? <span className={`${ui.tag} ${ui.tagBuy}`}>{item.add_verdict}</span> : <span className={ui.muted}>{t('report.noAdd')}</span>}</span></div>
                    <div className={ui.row}><span className={ui.k}>{t('zt.label.flyaway')}</span><span className={ui.v}>{item.flyaway ? <span className={`${ui.tag} ${ui.tagWarn}`}>{item.flyaway}</span> : <span className={ui.muted}>{t('zt.none')}</span>}</span></div>
                    <div className={ui.row}>
                      <span className={ui.k}>{t('zt.label.sellsShort')}</span>
                      <span className={`${ui.v} ${ui.tags}`}>
                        {today.map(sell => <span key={sell} className={`${ui.tag} ${ui.tagSell}`}>{sell}</span>)}
                        {earlier.length > 0 ? <span className={ui.muted}>{t('report.earlierSells', { list: earlier.join(' · ') })}</span> : null}
                        {today.length === 0 && earlier.length === 0 ? <span className={ui.muted}>{t('zt.none')}</span> : null}
                      </span>
                    </div>
                    {((item.white ?? 0) > 0 || (item.yellow ?? 0) > 0) ? (
                      <div className={ui.row}>
                        <span className={ui.k}>{'双线' /* i18n-allow */}</span>
                        <span className={`${ui.v} ${ui.muted}`}>
                          {`白 ${(item.white ?? 0) > 0 ? formatPrice(item.white!) : '—'} / 黄 ${(item.yellow ?? 0) > 0 ? formatPrice(item.yellow!) : '—'}${item.line ? ` · ${item.line}` : ''}` /* i18n-allow */}
                          {item.ma240_pressure ? <span className={`${ui.tag} ${ui.tagWarn}`} style={{ marginLeft: 4 }}>⚠ {item.ma240_pressure}</span> : null}
                        </span>
                      </div>
                    ) : null}
                    {item.dual_stop?.structure_stop !== undefined ? (
                      <div className={ui.row}>
                        <span className={ui.k}>{'止损' /* i18n-allow */}</span>
                        <span className={`${ui.v} ${ui.muted}`}>
                          {`结构 ${formatPrice(item.dual_stop.structure_stop)} · -7% ${item.dual_stop.hard_stop_half !== undefined ? formatPrice(item.dual_stop.hard_stop_half) : '—'} · -9.5% ${item.dual_stop.hard_stop_clear !== undefined ? formatPrice(item.dual_stop.hard_stop_clear) : '—'}` /* i18n-allow */}
                        </span>
                      </div>
                    ) : null}
                    {item.kelly_sizing?.summary ? (
                      <div className={ui.row}>
                        <span className={ui.k}>{'仓位' /* i18n-allow */}</span>
                        <span className={`${ui.v} ${ui.muted}`}>{item.kelly_sizing.summary}</span>
                      </div>
                    ) : null}
                    <div className={ui.row}><span className={ui.k}>BOLL</span><span className={`${ui.v} ${ui.muted}`}>{t('zt.bollValue', { day: item.boll_day ?? '—', week: item.boll_week ?? '—' })}</span></div>
                  </div>
                </details>
              )
            })}
          </div>
        )}
      </Section>

      <Section title={t('report.picksTitle')} count={unpublished ? undefined : t('report.countStocks', { count: picks.length })}
        hint={[t('report.picksLead'), report.rules?.exclude ? t('report.rules', { rules: report.rules.exclude }) : '', t('report.disclaimer')].filter(Boolean).join('\n')}>
        {report.dsh_sync?.gated ? (
          <div className={ui.note}>
            🔒 {report.dsh_sync.gate_reason || '活跃市值空头区间，硬闸门已拦截推送并清空工作台今日选股' /* i18n-allow */}
          </div>
        ) : null}
        <SectorBreadthBlock breadth={report.sector_breadth} />
        {!unpublished && (report.blocks?.length ?? 0) > 0 ? (() => {
          const summary = (report.blocks ?? [])
            .filter(b => b.known !== false && typeof b.name === 'string' && b.name !== '')
            .map((b) => {
              const rawCount = b.count ?? 0
              const keptCount = picks.filter(p => (p.sources ?? []).includes(b.name)).length
              return t('report.blockSummaryItem', { name: b.name, raw: rawCount, kept: keptCount })
            })
            .join(' · ')
          return summary !== '' ? <p className={ui.lead}>{summary}</p> : null
        })() : null}
        {unpublished ? <div className={ui.note}>{t('report.unpublished')}</div> : picks.length === 0 ? <div className={ui.empty}>{t('report.empty')}</div> : (
          <div className={ui.cards}>
            {picks.map(item => {
              const ind = item.industry_name || item.industry || ''
              const br = item.sector_breadth_pct !== undefined && item.sector_breadth_pct !== null ? ` ${item.sector_breadth_pct.toFixed(0)}%` : ''
              const ds = item.dual_stop
              const ks = item.kelly_sizing
              const footerParts: string[] = []
              if (ds?.structure_stop !== undefined) {
                footerParts.push(`止损 ${formatPrice(ds.structure_stop)} / -7% ${ds.hard_stop_half !== undefined ? formatPrice(ds.hard_stop_half) : '—'} / -9.5% ${ds.hard_stop_clear !== undefined ? formatPrice(ds.hard_stop_clear) : '—'}`) // i18n-allow
              }
              if (ks?.suggested_cap_pct !== undefined) {
                footerParts.push(`仓位上限 ${ks.suggested_cap_pct.toFixed(1)}%`) // i18n-allow
              }
              return (
                <div key={item.code} className={`${ui.card} ${ui.clickable}`} role="button" tabIndex={0} onClick={() => { open(item.code, item.name) }}>
                  <StockHead name={item.name ?? ''} code={item.code} close={item.close} pctChg={item.pct_chg} />
                  <div className={ui.tags}>
                    {ind ? <span className={ui.tag}>{`${ind}${br}`}</span> : null}
                    {item.is_sector_leader ? <span className={`${ui.tag} ${ui.tagSrc}`}>{'中军' /* i18n-allow */}</span> : null}
                    {(item.reasons ?? []).map(reason => <span key={reason} className={reasonTagClass(reason)}>{reason}</span>)}
                    {(item.b1_flaws ?? []).map(flaw => <span key={flaw} className={`${ui.tag} ${ui.tagWarn}`}>⚠ {flaw}</span>)}
                    {item.ma240_pressure ? <span className={`${ui.tag} ${ui.tagWarn}`}>⚠ {item.ma240_pressure}</span> : null}
                    {(item.b1_flaw_penalty ?? 0) > 0 ? <span className={`${ui.tag} ${ui.tagSell}`}>{`扣${item.b1_flaw_penalty}分` /* i18n-allow */}</span> : null}
                  </div>
                  {footerParts.length > 0 ? <div className={ui.muted} style={{ fontSize: 11.5 }}>{footerParts.join(' · ')}</div> : null}
                </div>
              )
            })}
          </div>
        )}
        {!unpublished && dropped.length > 0 ? (
          <details>
            <summary className={ui.lead}>{t('report.dropped', { count: dropped.length })}</summary>
            {dropped.map(item => (
              <div key={item.code} className={ui.listRow} role="button" tabIndex={0} onClick={() => { open(item.code, item.name) }}>
                <span className={ui.stockName}>{item.name || item.code}</span>
                <span className={ui.code}>{item.code}</span>
                <span className={ui.listReason}>{item.reason ?? ''}</span>
              </div>
            ))}
          </details>
        ) : null}
      </Section>

      {observation ? <ObservationCard t={t} data={observation} day={report.date} />
        : observationNotice === 'invalid' ? (
          <Section title={t('observation.title')}>
            <div className={ui.note} role="status">{t('observation.invalid')}</div>
          </Section>
        ) : null}

      {(() => {
        const weeklyDiv = report.dividend?.timeframe === 'weekly'
        const divTitle = weeklyDiv ? '红利组 · 周线B1' : t('report.dividendTitle') // i18n-allow
        const divHint = weeklyDiv ? '电力、银行、保险按周线白>黄且出现周线 B1 筛选' : t(dividendTrendFilter ? 'report.dividendTrendLead' : 'report.dividendLead') // i18n-allow
        const divEmpty = weeklyDiv ? '本周没有符合条件的红利组周线 B1。' : t(dividendTrendFilter ? 'report.dividendTrendEmpty' : 'report.dividendEmpty') // i18n-allow
        return (
          <Section title={divTitle} count={t('report.dividendCount', { count: dividend.length, total: report.dividend?.total ?? 0 })} hint={divHint}>
            {dividend.length === 0 ? <div className={ui.empty}>{divEmpty}</div> : (
              <div className={ui.cards}>
                {dividend.map(item => (
                  <div key={item.code} className={`${ui.card} ${ui.clickable}`} role="button" tabIndex={0} onClick={() => { open(item.code, item.name) }}>
                    <StockHead name={item.name ?? ''} code={item.code} close={item.close} pctChg={item.pct_chg} />
                    <div className={ui.tags}>
                      {item.industry ? <span className={ui.tag}>{item.industry}</span> : null}
                      <span className={`${ui.tag} ${ui.tagBuy}`}>
                        {weeklyDiv
                          ? ((item.weekly_b1_streak ?? 0) > 1 ? `连续${item.weekly_b1_streak}周B1` : (item.weekly_b1_text || item.weekly_b1_today || '周B1')) // i18n-allow
                          : ((item.b1_streak ?? 0) > 1 ? t('report.b1Streak', { n: item.b1_streak }) : (item.b1_text || item.b1_today))}
                      </span>
                      {item.brick ? <span className={ui.tag}>{item.brick}</span> : null}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </Section>
        )
      })()}

      <Section title={t('report.followTitle')} hint={t('report.followLead')}>
        {follow.length === 0 ? <div className={ui.empty}>{t('report.followEmpty')}</div> : follow.map(([n, row]) => (
          <div key={n} className={ui.card} style={{ marginBottom: 8 }}>
            <div className={ui.statLabel}>{t('report.followHorizon', { n, count: row.count ?? 0 })}</div>
            <div className={ui.stats}>
              <div className={ui.stat}><div className={ui.statLabel}>{t('report.statAvg')}</div><div className={`${ui.statValue} ${signClass(row.avg)}`}>{pct(row.avg)}</div></div>
              <div className={ui.stat}><div className={ui.statLabel}>{t('report.statWin')}</div><div className={ui.statValue}>{rate(row.win_rate)}</div></div>
              <div className={ui.stat}><div className={ui.statLabel}>{t('report.statExcess')}</div><div className={`${ui.statValue} ${signClass(row.avg_excess)}`}>{pct(row.avg_excess)}</div></div>
            </div>
          </div>
        ))}
      </Section>

    </>
  )
}

/** 结论标签颜色：按技能输出的结论文字（跑赢 / 跑输 / 样本不足）。 */
function verdictClass(text: string | undefined): string {
  if (text === undefined) return ui.tag!
  if (text.includes('跑赢')) return `${ui.tag} ${ui.tagBuy}` // i18n-allow: 技能输出的结论关键词
  if (text.includes('跑输')) return `${ui.tag} ${ui.tagSell}` // i18n-allow: 技能输出的结论关键词
  if (text.includes('样本不足')) return `${ui.tag} ${ui.tagWarn}` // i18n-allow: 技能输出的结论关键词
  return ui.tag!
}

function GroupRow({ label, group }: { label: string; group: ClientForwardGroup }) {
  return (
    <tr>
      <td>{label}</td>
      <td>{group.days}</td>
      <td>{group.count}</td>
      <td className={signClass(group.avg)}>{pct(group.avg)}</td>
      <td>{rate(group.win_rate)}</td>
      <td>{rate(group.beat_random_rate)}</td>
    </tr>
  )
}

export function ForwardView({ t, data }: { t: ReportTranslate; data: ClientForwardTest }) {
  const horizons = data.horizons ?? []
  const first = horizons[0]
  const finished = Object.values(data.summary ?? {}).some(row => row.picks.days > 0)
  const earliest = (data.days ?? []).map(day => day.date).sort()[0]
  const notes = (data.notes ?? []).join('\n')
  const meta = <p className={`${ui.lead} ${ui.hintAnchor}`}>{t('forward.meta', { days: data.report_days ?? 0, pending: data.pending_days ?? 0, through: isoDate(data.local_through) })}
    {notes ? <ReportHint label={t('report.tabForward')} text={notes} /> : null}
  </p>
  if (!finished) {
    return (
      <>
        {meta}
        <div className={`${ui.card} ${ui.empty}`}>
          {earliest !== undefined
            ? t('forward.waiting', { reports: data.report_days ?? 0, first: isoDate(earliest), ready: addWeekdays(earliest, 5) })
            : t('forward.noReports')}
        </div>
      </>
    )
  }
  return (
    <>
      {meta}
      {horizons.map((n) => {
        const row = data.summary?.[String(n)]
        if (row === undefined) return null
        const ci = row.picks.excess_ci
        return (
          <div key={n} className={ui.card} style={{ marginBottom: 8 }}>
            <div className={ui.stockHead}>
              <span className={ui.stockName}>{t('forward.horizon', { n })}</span>
              {row.verdict ? <span className={verdictClass(row.verdict)}>{row.verdict}</span> : null}
            </div>
            <div className={ui.stats}>
              <div className={ui.stat}>
                <div className={ui.statLabel}>{t('forward.statPicks')}</div>
                <div className={`${ui.statValue} ${signClass(row.picks.avg)}`}>{pct(row.picks.avg)}</div>
                <div className={ui.statHint}>{t('forward.statCount', { count: row.picks.count, days: row.picks.days })}</div>
              </div>
              <div className={ui.stat}>
                <div className={ui.statLabel}>{t('forward.statRandom')}</div>
                <div className={`${ui.statValue} ${signClass(row.random_avg)}`}>{pct(row.random_avg)}</div>
                <div className={ui.statHint}>{t('forward.statBench', { value: pct(row.bench_avg) })}</div>
              </div>
              <div className={ui.stat}>
                <div className={ui.statLabel}>{t('forward.statExcess')}</div>
                <div className={`${ui.statValue} ${signClass(row.picks.excess_vs_random)}`}>{pct(row.picks.excess_vs_random)}</div>
                <div className={ui.statHint}>{ci ? t('forward.ci', { low: pct(ci[0]), high: pct(ci[1]) }) : t('forward.noCi')}</div>
              </div>
            </div>
            <table className={ui.table}>
              <thead>
                <tr>
                  <th>{t('forward.colGroup')}</th>
                  <th>{t('forward.colDays')}</th>
                  <th>{t('forward.colCount')}</th>
                  <th>{t('forward.colAvg')}</th>
                  <th>{t('forward.colWin')}</th>
                  <th>{t('forward.colBeat')}</th>
                </tr>
              </thead>
              <tbody>
                <GroupRow label={t('forward.picks')} group={row.picks} />
                <GroupRow label={t('forward.dropped')} group={row.dropped} />
              </tbody>
            </table>
          </div>
        )
      })}
      {first !== undefined && data.by_source !== undefined && Object.keys(data.by_source).length > 0 ? (
        <Section title={t('forward.bySource', { n: first })}>
          <table className={ui.table}>
            <tbody>
              {Object.entries(data.by_source).map(([name, groups]) => {
                const group = groups[String(first)]
                return group === undefined ? null : <GroupRow key={name} label={name} group={group} />
              })}
            </tbody>
          </table>
        </Section>
      ) : null}
      {data.days !== undefined && data.days.length > 0 && first !== undefined ? (
        <Section title={t('forward.days')}>
          {data.days.map(day => (
            <div key={day.date} className={ui.listRow} style={{ cursor: 'default' }}>
              <span>{isoDate(day.date)}</span>
              <span className={ui.muted}>{t('forward.dayCounts', { picks: day.picks, dropped: day.dropped })}</span>
              <span className={ui.listReason}>
                {t('forward.dayReturns', { picks: pct(day.picks_avg[String(first)]), random: pct(day.universe[String(first)]), dropped: pct(day.dropped_avg[String(first)]) })}
              </span>
            </div>
          ))}
        </Section>
      ) : null}
    </>
  )
}

export interface ReportPanelProps {
  t: ReportTranslate
  onClose(): void
}

export function ReportPanel({ t, onClose }: ReportPanelProps) {
  const [tab, setTab] = useState<'report' | 'forward' | 'replay'>('report')
  const [days, setDays] = useState<ClientReportDays | null | 'loading'>('loading')
  const [date, setDate] = useState('')
  const [report, setReport] = useState<ClientReportDay | null | 'loading' | undefined>(undefined)
  const [forward, setForward] = useState<ClientForwardTestResult | null | 'loading' | undefined>(undefined)
  const [forwardRound, setForwardRound] = useState(0)
  const [replayRound, setReplayRound] = useState(0)
  const [generation, setGeneration] = useState<ReportGenerationStatus>({ state: 'idle' })
  const [reportRound, setReportRound] = useState(0)
  const generationRequest = useRef<AbortController | null>(null)
  const pollTimer = useRef<number | undefined>(undefined)
  const replaySelection = useRef(Promise.resolve())
  const [replayError, setReplayError] = useState(false)

  const focusSignal = (signal: ReplaySignal, target: ReplayChartTarget): void => {
    const focus: ReplayChartFocus = { signal, symbol: toSymbol(signal.code), target }
    setReplayError(false)
    replayChartFocus.set(focus)
    replaySelection.current = replaySelection.current.then(async () => {
      if (replayChartFocus.getSnapshot() !== focus) return
      const selected = await putHostSelection({ market: 'cn', symbol: focus.symbol, name: signal.name }).catch(() => false)
      if (!selected && replayChartFocus.getSnapshot() === focus) {
        replayChartFocus.set(null)
        setReplayError(true)
      }
    })
  }

  useEffect(() => {
    if (tab !== 'replay') return
    return () => { replayChartFocus.set(null) }
  }, [tab])

  const checkGeneration = (start: boolean) => {
    generationRequest.current?.abort()
    window.clearTimeout(pollTimer.current)
    const controller = new AbortController()
    generationRequest.current = controller
    let following = start
    if (start) setGeneration({ state: 'running' })
    const update = async (launch: boolean) => {
      try {
        const result = await reportGeneration(launch, controller.signal)
        if (controller.signal.aborted) return
        setGeneration(result)
        if (result.state === 'running') {
          following = true
          pollTimer.current = window.setTimeout(() => { void update(false) }, 2000)
        } else if (result.state === 'generated' && following) {
          setDate(current => !current || result.date >= current ? result.date : current)
          setReportRound(n => n + 1)
        } else if (result.state === 'skipped' && following) {
          setReportRound(n => n + 1)
        }
      } catch {
        if (!controller.signal.aborted) setGeneration({ state: 'failed' })
      }
    }
    void update(start)
  }
  useEffect(() => {
    checkGeneration(false)
    return () => { generationRequest.current?.abort(); window.clearTimeout(pollTimer.current) }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    let latest = ''
    let timer: number | undefined
    const refresh = async () => {
      const list = await fetchReportDays(controller.signal)
      if (controller.signal.aborted) return
      if (list?.available || !latest) setDays(list)
      const newest = list?.available ? list.days[0] : undefined
      if (newest) {
        const previous = latest
        latest = newest
        setDate(selected => !selected || selected === previous ? newest : selected)
      }
      timer = window.setTimeout(() => { void refresh() }, 60_000)
    }
    void refresh()
    return () => { controller.abort(); window.clearTimeout(timer) }
  }, [reportRound])

  const published = days && days !== 'loading' && days.available ? days.lastPublished : undefined
  useEffect(() => {
    if (date === '') return
    const controller = new AbortController()
    setReport('loading')
    void fetchReportDay(date, controller.signal).then((day) => { if (!controller.signal.aborted) setReport(day) })
    return () => { controller.abort() }
  }, [date, published, reportRound])

  useEffect(() => {
    if (tab !== 'forward') return
    const controller = new AbortController()
    setForward('loading')
    void fetchForwardTest(controller.signal, forwardRound > 0).then((result) => { if (!controller.signal.aborted) setForward(result) })
    return () => { controller.abort() }
  }, [tab, forwardRound])

  const dayList = days !== 'loading' && days !== null && days.available ? days.days : []
  const latestDay = dayList[0]
  useEffect(() => {
    if (tab === 'report' && latestDay !== undefined && date !== '' && date !== latestDay) {
      historicalReportDate.set(date)
    } else {
      historicalReportDate.set(null)
    }
    return () => { historicalReportDate.set(null) }
  }, [tab, latestDay, date])
  const index = dayList.indexOf(date)
  const older = index >= 0 && index + 1 < dayList.length ? dayList[index + 1] : undefined
  const newer = index > 0 ? dayList[index - 1] : undefined

  return (
    <div className={shared.panel} data-dshtrading-report-panel="" role="panel" aria-label={t('stage.report')}>
      <header className={shared.head}>
        <strong className={shared.title}>{t('stage.report')}</strong>
        <span className={shared.spacer} />
        <button type="button" className={shared.closeBtn} aria-label={t('flash.close')} title={t('flash.close')} onClick={onClose}>×</button>
      </header>
      <div className={shared.body}>
        <div className={shared.controls}>
          <div className={shared.seg} role="group" aria-label={t('stage.report')}>
            <button type="button" className={shared.segBtn} aria-pressed={tab === 'report'} onClick={() => { setTab('report') }}>{t('report.tabReport')}</button>
            <button type="button" className={shared.segBtn} aria-pressed={tab === 'forward'} onClick={() => { setTab('forward') }}>{t('report.tabForward')}</button>
            <button type="button" className={shared.segBtn} aria-pressed={tab === 'replay'} onClick={() => { setTab('replay') }}>{t('replay.tab')}</button>
          </div>
          <span className={shared.spacer} />
          {tab === 'forward' ? (
            <button type="button" className={shared.ghostBtn} disabled={forward === 'loading'} onClick={() => { setForwardRound(value => value + 1) }}>{t('forward.refresh')}</button>
          ) : tab === 'report' ? (
            <button type="button" className={shared.ghostBtn} title={t('report.regenerateHint')} disabled={generation.state === 'running'}
              onClick={() => checkGeneration(true)}>{t(generation.state === 'running' ? 'report.generating' : 'report.regenerate')}</button>
          ) : tab === 'replay' ? (
            <button type="button" className={shared.ghostBtn} onClick={() => { setReplayRound(value => value + 1) }}>{t('replay.refresh')}</button>
          ) : null}
        </div>
        {tab === 'report' && generation.state !== 'idle' && generation.state !== 'running' && (
          <div className={generation.state === 'generated' && generation.published ? ui.lead : ui.note} role="status">{generation.state === 'generated'
            ? t(generation.published ? 'report.regenerated' : 'report.notSynced', { date: generation.date, reason: generation.reason })
            : generation.state === 'skipped' ? generation.reason
            : generation.reason ? t('report.generateFailedDetail', { reason: generation.reason }) : t('report.generateError')}</div>
        )}
        {tab === 'report' && dayList.length > 0 ? (
          <div className={shared.controls}>
            <button type="button" className={shared.ghostBtn} disabled={older === undefined} onClick={() => { if (older !== undefined) setDate(older) }}>{t('report.prev')}</button>
            <select className={shared.select} aria-label={t('report.date')} value={date} onChange={(event) => { setDate(event.target.value) }}>
              {dayList.map(day => <option key={day} value={day}>{day}</option>)}
            </select>
            <button type="button" className={shared.ghostBtn} disabled={newer === undefined} onClick={() => { if (newer !== undefined) setDate(newer) }}>{t('report.next')}</button>
          </div>
        ) : null}

        {tab === 'report' ? (
          <>
            {days === 'loading' ? <div className={ui.empty}>{t('report.loading')}</div> : null}
            {days === null ? <div className={ui.note}>{t('report.error')}</div> : null}
            {days !== 'loading' && days !== null && !days.available ? <div className={ui.note}>{t('report.unavailable', { reason: days.reason })}</div> : null}
            {days !== 'loading' && days !== null && days.available && days.days.length === 0 ? <div className={ui.empty}>{t('report.none')}</div> : null}
            {report === 'loading' ? <div className={ui.empty}>{t('report.loading')}</div> : null}
            {report === null ? <div className={ui.note}>{t('report.error')}</div> : null}
            {report !== undefined && report !== 'loading' && report !== null && !report.available ? <div className={ui.note}>{t('report.unavailable', { reason: report.reason })}</div> : null}
            {report !== undefined && report !== 'loading' && report !== null && report.available ? <ReportView
              t={t} report={report.report} published={published}
              observation={date === dayList[0] || report.goldObservation?.days.some(row => row.date === date) ? report.goldObservation : undefined}
              observationNotice={date === dayList[0] ? report.goldObservationNotice : undefined} /> : null}
          </>
        ) : tab === 'forward' ? (
          <>
            {forward === 'loading' ? <div className={ui.empty}>{t('forward.loading')}</div> : null}
            {forward === null ? <div className={ui.note}>{t('report.error')}</div> : null}
            {forward !== undefined && forward !== 'loading' && forward !== null && !forward.available ? <div className={ui.note}>{t('forward.unavailable', { reason: forward.reason })}</div> : null}
            {forward !== undefined && forward !== 'loading' && forward !== null && forward.available ? <ForwardView t={t} data={forward.result} /> : null}
          </>
        ) : <>
          {replayError ? <div className={ui.note} role="status">{t('replay.chartFailed')}</div> : null}
          <ReportReplay t={t} onStock={focusSignal} refreshRound={replayRound} />
        </>}
      </div>
    </div>
  )
}
