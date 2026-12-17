'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { Ban } from 'lucide-react'
import { createClient } from '@/src/shared/utils/supabase/client'

const fmt = (v: number) =>
  new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(v)

const round2 = (v: number) => Math.round(v * 100) / 100

function pad(n: number) { return String(n).padStart(2, '0') }

const MONTH_NAMES = [
  'janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho',
  'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro',
]

function calcPenalty(type: string, fixedMonths: number, rentValue: number, customAmount: number): number {
  if (type === 'fixed_months') return fixedMonths * rentValue
  if (type === 'custom') return customAmount
  return 0
}

const DAY_MS = 1000 * 60 * 60 * 24

function parseLocalDate(dateStr: string): Date {
  const [y, m, d] = dateStr.split('-').map(Number)
  return new Date(y, m - 1, d)
}

function lastDayOfMonth(year: number, month0: number): number {
  return new Date(year, month0 + 1, 0).getDate()
}

// Dia do mês limitado ao último dia real (evita transbordo de 31 em meses curtos).
function dayInMonth(year: number, month0: number, day: number): Date {
  return new Date(year, month0, Math.min(day, lastDayOfMonth(year, month0)))
}

// Mês de referência (YYYY-MM-01) da parcela cujo ciclo de faturamento contém a data.
// Espelha generateMonthEntries: o ciclo da referência M vai de dayInMonth(M, dueDay)
// até dayInMonth(M+1, dueDay). Uma saída no meio desse ciclo pertence à parcela M,
// que pode ser o mês ANTERIOR ao da data da saída.
// Ex.: vencimento dia 30, saída 15/12 → parcela de novembro (fatura 30/11 → 30/12).
function cycleRefMonth(dateStr: string, dueDay: number): { year: number; month0: number } {
  const [y, m, d] = dateStr.split('-').map(Number)
  const month0 = m - 1
  const startDay = Math.min(dueDay, lastDayOfMonth(y, month0))
  if (d >= startDay) return { year: y, month0 }
  return month0 === 0 ? { year: y - 1, month0: 11 } : { year: y, month0: month0 - 1 }
}

// Proporcional da parcela de saída: dias ocupados dentro do ciclo de faturamento
// (do início do ciclo — ou do início do contrato, se mais tarde — até a data da saída).
// Base comercial de 30 dias, igual ao gerador de mensalidades.
function calcExitProRata(
  rescissionDate: string,
  contractStartDate: string,
  dueDay: number,
  value: number,
): { amount: number; days: number } {
  const ref = cycleRefMonth(rescissionDate, dueDay)
  const cycleStart = dayInMonth(ref.year, ref.month0, dueDay)
  const nextMonth0 = ref.month0 === 11 ? 0 : ref.month0 + 1
  const nextYear = ref.month0 === 11 ? ref.year + 1 : ref.year
  const cycleEnd = dayInMonth(nextYear, nextMonth0, dueDay)
  const cycleDays = Math.round((cycleEnd.getTime() - cycleStart.getTime()) / DAY_MS)

  const contractStart = parseLocalDate(contractStartDate)
  const resc = parseLocalDate(rescissionDate)
  const actualStart = contractStart.getTime() > cycleStart.getTime() ? contractStart : cycleStart
  const days = Math.max(0, Math.round((resc.getTime() - actualStart.getTime()) / DAY_MS))
  const amount = cycleDays > 0 && days >= cycleDays ? value : round2((value / 30) * days)
  return { amount, days }
}

interface EntryRow {
  id: string
  reference_month: string
  is_paid: boolean
  caucao_amount: number | null
  rent_value: number | null
  water_amount: number | null
  energy_amount: number | null
  energy_paid: boolean | null
  energy_caucao_amount: number | null
  extra_amount: number | null
}

interface Contract {
  id: string
  status: string
  property_id: string
  rent_value: number
  guarantee_amount?: number
  due_day?: number
  start_date: string
  end_date?: string
  water_billing_type?: string
  water_value?: number
  energy_billing_type?: string
  energy_value?: number
  rescission_penalty_type?: string
  rescission_fixed_months?: number
  property?: { title: string } | null
  tenant?: { full_name: string } | null
}

interface Props {
  contract: Contract
}

export function ContractStatusButton({ contract }: Props) {
  const router = useRouter()
  const [showModal, setShowModal] = useState(false)
  const [loading, setLoading] = useState(false)
  const [loadingData, setLoadingData] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [entries, setEntries] = useState<EntryRow[]>([])

  const today = (() => {
    const d = new Date()
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
  })()

  const [rescissionDate, setRescissionDate] = useState(today)
  const [customPenalty, setCustomPenalty] = useState(0)
  const [damages, setDamages] = useState(0)
  const [applyPenaltyToCaucao, setApplyPenaltyToCaucao] = useState(true)
  const [generateProRata, setGenerateProRata] = useState(true)
  // Abater do caução (o inquilino não paga, a cobrança fica quitada com o caução)
  const [payRentWithCaucao, setPayRentWithCaucao] = useState(false)   // aluguel + água
  const [payEnergyWithCaucao, setPayEnergyWithCaucao] = useState(false) // energia / consumo em aberto

  if (contract.status === 'rescindido') return null

  const penaltyType = contract.rescission_penalty_type ?? 'none'
  const fixedMonths = contract.rescission_fixed_months ?? 3
  const rentValue = contract.rent_value ?? 0
  const guaranteeAmount = contract.guarantee_amount ?? 0
  const waterBilling = contract.water_billing_type ?? 'not_included'

  const waterFixed = waterBilling === 'fixed' ? (contract.water_value ?? 0) : 0
  const energyFixed = contract.energy_billing_type === 'fixed' ? (contract.energy_value ?? 0) : 0
  const hasConsumption = waterBilling === 'consumption' || contract.energy_billing_type === 'consumption'

  const dueDay = contract.due_day ?? 10

  // Parcela de saída = aquela cujo ciclo de faturamento contém a data da saída.
  // Com vencimento no fim do mês, costuma ser o mês ANTERIOR ao da saída
  // (ex.: vencimento 30, saída 15/12 → parcela de novembro, que fatura 30/11 → 30/12).
  const exitRef = cycleRefMonth(rescissionDate, dueDay)
  const exitMonth = `${exitRef.year}-${pad(exitRef.month0 + 1)}-01`
  const exitMonthLabel = `${MONTH_NAMES[exitRef.month0]} de ${exitRef.year}`

  const penalty = calcPenalty(penaltyType, fixedMonths, rentValue, customPenalty)

  // Proporcional da parcela de saída (dias ocupados × aluguel + água/energia fixas)
  const proRataInfo = calcExitProRata(rescissionDate, contract.start_date, dueDay, rentValue)
  const proRataRent = proRataInfo.amount
  const proRataWater = waterFixed > 0 ? calcExitProRata(rescissionDate, contract.start_date, dueDay, waterFixed).amount : 0
  const proRataEnergy = energyFixed > 0 ? calcExitProRata(rescissionDate, contract.start_date, dueDay, energyFixed).amount : 0
  const proRataDays = proRataInfo.days
  const proRataNonEnergy = round2(proRataRent + proRataWater)
  const proRata = round2(proRataNonEnergy + proRataEnergy)

  // Mensalidades ANTERIORES em aberto (meses cheios antes do mês da saída) — aluguel + água, energia à parte.
  // Já desconta o que porventura esteja quitado com caução. Mais antigo primeiro.
  const priorItems: { id: string; nonEnergy: number }[] = []
  let priorTotal = 0
  // Energia/consumo em aberto (meses anteriores) — para abater do caução, se marcado.
  const openEnergyItems: { id: string; amount: number }[] = []
  let openEnergyTotal = 0

  for (const e of entries) {
    const isExitMonth = e.reference_month === exitMonth
    if (!e.is_paid && !isExitMonth) {
      const rent = e.rent_value ?? contract.rent_value ?? 0
      const water = waterBilling === 'fixed' ? (e.water_amount || contract.water_value || 0)
        : waterBilling === 'consumption' ? (e.water_amount || 0) : 0
      const nonEnergy = round2(rent + water + (e.extra_amount || 0) - (Number(e.caucao_amount) || 0))
      if (nonEnergy > 0) { priorTotal = round2(priorTotal + nonEnergy); priorItems.push({ id: e.id, nonEnergy }) }
    }
    if (!e.energy_paid && !isExitMonth) {
      const en = round2((e.energy_amount || 0) - (Number(e.energy_caucao_amount) || 0))
      if (en > 0) { openEnergyTotal = round2(openEnergyTotal + en); openEnergyItems.push({ id: e.id, amount: en }) }
    }
  }

  // Energia de consumo já lançada na PRÓPRIA parcela de saída (não é "mês anterior",
  // mas também precisa ser quitada). Ex.: consumo de energia da parcela de novembro.
  const exitEntry = entries.find(e => e.reference_month === exitMonth)
  const exitEnergyConsumption = contract.energy_billing_type === 'consumption' && exitEntry && !exitEntry.energy_paid
    ? Math.max(0, round2((Number(exitEntry.energy_amount) || 0) - (Number(exitEntry.energy_caucao_amount) || 0)))
    : 0

  // Aluguel + água que o caução pode cobrir: meses anteriores em aberto + proporcional da saída
  const rentToCover = round2(priorTotal + proRataNonEnergy)
  // Energia que o caução pode cobrir: energia em aberto (anteriores) + energia fixa do proporcional
  // + energia de consumo já lançada na parcela de saída.
  const energyToSettle = round2(openEnergyTotal + proRataEnergy + exitEnergyConsumption)

  // Distribuição do caução: multa + avarias primeiro, depois aluguel+água, depois energia. Cada parte capada no que sobra.
  const caucaoForRent = Math.max(0, round2(guaranteeAmount - (applyPenaltyToCaucao ? penalty : 0) - damages))
  const rentCovered = payRentWithCaucao ? Math.min(rentToCover, caucaoForRent) : 0
  const caucaoForEnergy = Math.max(0, round2(caucaoForRent - rentCovered))
  const energyCovered = payEnergyWithCaucao ? Math.min(energyToSettle, caucaoForEnergy) : 0

  const rentExcess = round2(rentToCover - rentCovered)
  const energyExcess = round2(energyToSettle - energyCovered)

  const caucaoDeductions = round2((applyPenaltyToCaucao ? penalty : 0) + damages + rentCovered + energyCovered)
  const caucaoBalance = round2(guaranteeAmount - caucaoDeductions)

  const openModal = async () => {
    setShowModal(true)
    setLoadingData(true)
    setPayRentWithCaucao(false)
    setPayEnergyWithCaucao(false)
    try {
      const supabase = createClient()
      const { data } = await supabase
        .from('monthly_entries')
        .select('id, reference_month, is_paid, caucao_amount, rent_value, water_amount, energy_amount, energy_paid, energy_caucao_amount, extra_amount')
        .eq('contract_id', contract.id)
        .order('reference_month', { ascending: true })
      setEntries((data as EntryRow[]) ?? [])
    } catch {
      setEntries([])
    } finally {
      setLoadingData(false)
    }
  }

  const handleConfirm = async () => {
    setLoading(true)
    setError(null)
    try {
      const supabase = createClient()

      const { error: contractErr } = await supabase
        .from('contracts')
        .update({ status: 'rescindido', is_active: false, end_date: rescissionDate })
        .eq('id', contract.id)
      if (contractErr) throw new Error(contractErr.message)

      // Distribui o caução de aluguel+água: meses anteriores (mais antigo primeiro), depois o proporcional.
      let remainingRent = rentCovered
      const priorRentCovers = priorItems.map(it => {
        const cover = payRentWithCaucao ? Math.min(it.nonEnergy, remainingRent) : 0
        remainingRent = round2(remainingRent - cover)
        return { id: it.id, nonEnergy: it.nonEnergy, cover: round2(cover) }
      })
      const proRataRentCover = payRentWithCaucao ? round2(Math.min(proRataNonEnergy, remainingRent)) : 0

      // Distribui o caução de energia: energia em aberto (anteriores), depois a energia da parcela
      // de saída (fixa do proporcional + consumo já lançado nela).
      let remainingEnergy = energyCovered
      const priorEnergyCovers = openEnergyItems.map(it => {
        const cover = payEnergyWithCaucao ? Math.min(it.amount, remainingEnergy) : 0
        remainingEnergy = round2(remainingEnergy - cover)
        return { id: it.id, amount: it.amount, cover: round2(cover) }
      })
      const exitEnergyChargedTotal = round2(proRataEnergy + exitEnergyConsumption)
      const exitEnergyCoverTotal = payEnergyWithCaucao ? round2(Math.min(exitEnergyChargedTotal, remainingEnergy)) : 0
      remainingEnergy = round2(remainingEnergy - exitEnergyCoverTotal)

      // 1) Lançamento proporcional da parcela de saída
      if ((generateProRata || payRentWithCaucao || payEnergyWithCaucao) && (proRata > 0 || exitEnergyChargedTotal > 0)) {
        const { data: { user } } = await supabase.auth.getUser()
        if (user) {
          // Ao abater do caução, a multa não é cobrada do inquilino neste lançamento
          const chargePenaltyToTenant = penalty > 0 && !applyPenaltyToCaucao && !payRentWithCaucao
          const nonEnergyFullyCovered = proRataNonEnergy <= 0 || proRataRentCover >= proRataNonEnergy - 0.001
          const energyFullyCovered = exitEnergyChargedTotal > 0 && exitEnergyCoverTotal >= exitEnergyChargedTotal - 0.001
          // Energia de consumo já lançada na parcela é preservada; energia fixa usa o proporcional.
          const exitEnergyAmount = contract.energy_billing_type === 'consumption'
            ? (exitEntry?.energy_amount ?? null)
            : (proRataEnergy > 0 ? proRataEnergy : null)

          const { error: entryErr } = await supabase
            .from('monthly_entries')
            .upsert({
              contract_id: contract.id,
              property_id: contract.property_id,
              owner_id: user.id,
              reference_month: exitMonth,
              due_date: rescissionDate,
              rent_value: proRataRent,
              water_amount: proRataWater > 0 ? proRataWater : null,
              energy_amount: exitEnergyAmount,
              extra_amount: chargePenaltyToTenant ? penalty : null,
              extra_description: chargePenaltyToTenant ? 'Multa rescisória' : null,
              is_paid: nonEnergyFullyCovered && proRataRentCover > 0 && !chargePenaltyToTenant,
              settled_by_caucao: proRataRentCover > 0,
              caucao_amount: proRataRentCover,
              payment_date: proRataRentCover > 0 ? rescissionDate : null,
              energy_paid: energyFullyCovered,
              energy_payment_date: energyFullyCovered ? rescissionDate : null,
              energy_caucao_amount: exitEnergyCoverTotal,
              notes: `Rescisão — proporcional ${proRataDays} dia(s) na parcela de ${exitMonthLabel}`,
            }, { onConflict: 'contract_id,reference_month', ignoreDuplicates: false })
          if (entryErr) throw new Error(`Erro ao gerar lançamento: ${entryErr.message}`)
        }
      }

      // 2) Abate do caução as mensalidades anteriores (aluguel + água)
      for (const oc of priorRentCovers) {
        if (!payRentWithCaucao || oc.cover <= 0) continue
        const fully = oc.cover >= oc.nonEnergy - 0.001
        const { error: e } = await supabase
          .from('monthly_entries')
          .update({
            caucao_amount: oc.cover,
            settled_by_caucao: true,
            is_paid: fully,
            payment_date: rescissionDate,
            notes: fully ? 'Aluguel/água quitado com o caução' : 'Parte do aluguel/água quitada com o caução',
          })
          .eq('id', oc.id)
        if (e) throw new Error(`Erro ao quitar aluguel em aberto: ${e.message}`)
      }

      // 3) Abate do caução a energia em aberto (meses anteriores)
      for (const ec of priorEnergyCovers) {
        if (!payEnergyWithCaucao || ec.cover <= 0) continue
        const fully = ec.cover >= ec.amount - 0.001
        const { error: e } = await supabase
          .from('monthly_entries')
          .update({
            energy_caucao_amount: ec.cover,
            energy_paid: fully,
            energy_payment_date: rescissionDate,
          })
          .eq('id', ec.id)
        if (e) throw new Error(`Erro ao quitar energia em aberto: ${e.message}`)
      }

      setShowModal(false)
      router.refresh()
    } catch (err: any) {
      setError(err.message)
    } finally {
      setLoading(false)
    }
  }

  return (
    <>
      <button
        onClick={openModal}
        title="Rescindir contrato"
        className="flex h-7 w-7 items-center justify-center rounded-md border border-rose-900/50 text-rose-400 transition hover:bg-rose-900/20 hover:border-rose-700"
      >
        <Ban size={13} />
      </button>

      {showModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4">
          <div className="w-full max-w-lg rounded-xl border border-slate-800 bg-slate-900 shadow-2xl overflow-y-auto max-h-[90vh]">
            <div className="border-b border-slate-800 p-6">
              <h2 className="text-lg font-semibold text-white">Rescindir contrato</h2>
              <p className="mt-1 text-sm text-slate-400">
                {contract.property?.title} · {contract.tenant?.full_name}
              </p>
            </div>

            <div className="space-y-6 p-6">
              {error && (
                <div className="rounded-md border border-red-900/50 bg-red-900/20 p-3 text-sm text-red-400">{error}</div>
              )}

              {/* Data de rescisão */}
              <div>
                <label className="block text-sm font-medium text-slate-300 mb-1">Data da saída</label>
                <input
                  type="date"
                  value={rescissionDate}
                  onChange={e => setRescissionDate(e.target.value)}
                  max={today}
                  className="h-10 rounded-md border border-slate-800 bg-slate-950 px-3 text-sm text-white focus:outline-none focus:ring-2 focus:ring-indigo-600"
                />
              </div>

              {/* Multa rescisória */}
              <div className="rounded-lg border border-slate-800 bg-slate-950 p-4 space-y-3">
                <p className="text-xs font-semibold uppercase tracking-widest text-slate-400">Multa rescisória</p>
                {penaltyType === 'none' && (
                  <p className="text-sm text-slate-500">Sem multa configurada.</p>
                )}
                {penaltyType === 'fixed_months' && (
                  <div className="flex justify-between text-sm">
                    <span className="text-slate-400">{fixedMonths}× aluguel ({fmt(rentValue)})</span>
                    <span className="font-semibold text-white">{fmt(penalty)}</span>
                  </div>
                )}
                {penaltyType === 'custom' && (
                  <div>
                    <label className="block text-xs text-slate-400 mb-1">Valor da multa (R$)</label>
                    <input
                      type="number"
                      step="0.01"
                      value={customPenalty}
                      onChange={e => setCustomPenalty(Number(e.target.value))}
                      className="h-9 w-full rounded-md border border-slate-800 bg-slate-900 px-3 text-sm text-white focus:outline-none focus:ring-2 focus:ring-indigo-600"
                    />
                  </div>
                )}
                {penalty > 0 && (
                  <label className="flex items-center gap-2 text-sm cursor-pointer">
                    <input type="checkbox" checked={applyPenaltyToCaucao} onChange={e => setApplyPenaltyToCaucao(e.target.checked)} className="accent-indigo-600" />
                    <span className="text-slate-300">Descontar multa do caução</span>
                  </label>
                )}
              </div>

              {/* Acerto de saída */}
              <div className="rounded-lg border border-slate-800 bg-slate-950 p-4 space-y-3">
                <p className="text-xs font-semibold uppercase tracking-widest text-slate-400">Acerto de saída</p>
                {loadingData ? (
                  <p className="text-sm text-slate-500">Carregando mensalidades...</p>
                ) : (
                  <>
                    {/* Proporcional do mês da saída */}
                    {proRata > 0 ? (
                      <>
                        <div className="flex justify-between text-sm">
                          <span className="text-slate-400">Proporcional — {proRataDays} dia(s) de {exitMonthLabel}</span>
                          <span className="font-semibold text-white">{fmt(proRata)}</span>
                        </div>
                        <div className="mt-1 space-y-0.5 text-xs text-slate-500 pl-1">
                          <div className="flex justify-between"><span>Aluguel</span><span>{fmt(proRataRent)}</span></div>
                          {waterFixed > 0 && <div className="flex justify-between"><span>Água (fixo)</span><span>{fmt(proRataWater)}</span></div>}
                          {energyFixed > 0 && <div className="flex justify-between"><span>Energia (fixo)</span><span>{fmt(proRataEnergy)}</span></div>}
                          {hasConsumption && (
                            <p className="mt-1 text-slate-600 italic">Consumo variável do mês é lançado na tela de Mensalidades.</p>
                          )}
                        </div>
                        <label className="flex items-center gap-2 text-sm cursor-pointer mt-2">
                          <input
                            type="checkbox"
                            checked={generateProRata || payRentWithCaucao}
                            disabled={payRentWithCaucao}
                            onChange={e => setGenerateProRata(e.target.checked)}
                            className="accent-indigo-600 disabled:opacity-50"
                          />
                          <span className="text-slate-300">Gerar cobrança proporcional</span>
                        </label>
                      </>
                    ) : (
                      <p className="text-sm text-slate-500">Sem proporcional a cobrar neste mês.</p>
                    )}

                    {/* Mensalidades anteriores em aberto */}
                    {priorTotal > 0 && (
                      <div className="flex justify-between border-t border-slate-800 pt-2 text-sm">
                        <span className="text-slate-400">Meses anteriores em aberto (aluguel + água)</span>
                        <span className="font-semibold text-white">{fmt(priorTotal)}</span>
                      </div>
                    )}

                    {/* Abater aluguel + água do caução */}
                    {guaranteeAmount > 0 && rentToCover > 0 && (
                      <label className="flex items-center gap-2 text-sm cursor-pointer">
                        <input type="checkbox" checked={payRentWithCaucao} onChange={e => setPayRentWithCaucao(e.target.checked)} className="accent-indigo-600" />
                        <span className="text-slate-300">Abater aluguel + água do caução ({fmt(rentToCover)})</span>
                      </label>
                    )}
                    {payRentWithCaucao && rentExcess > 0 && (
                      <p className="text-xs text-amber-400/90">
                        O caução cobre {fmt(rentCovered)} de aluguel+água. Faltam <span className="font-semibold">{fmt(rentExcess)}</span> que o inquilino continua devendo.
                      </p>
                    )}

                    {/* Energia / consumo em aberto */}
                    {energyToSettle > 0 && (
                      <div className="flex justify-between border-t border-slate-800 pt-2 text-sm">
                        <span className="text-slate-400">Energia / consumo em aberto</span>
                        <span className="font-semibold text-white">{fmt(energyToSettle)}</span>
                      </div>
                    )}
                    {guaranteeAmount > 0 && energyToSettle > 0 && (
                      <label className="flex items-center gap-2 text-sm cursor-pointer">
                        <input type="checkbox" checked={payEnergyWithCaucao} onChange={e => setPayEnergyWithCaucao(e.target.checked)} className="accent-indigo-600" />
                        <span className="text-slate-300">Abater energia do caução ({fmt(energyToSettle)})</span>
                      </label>
                    )}
                    {payEnergyWithCaucao && energyExcess > 0 && (
                      <p className="text-xs text-amber-400/90">
                        O caução cobre {fmt(energyCovered)} de energia. Faltam <span className="font-semibold">{fmt(energyExcess)}</span> que o inquilino continua devendo.
                      </p>
                    )}
                  </>
                )}
              </div>

              {/* Acerto da caução */}
              {guaranteeAmount > 0 && (
                <div className="rounded-lg border border-slate-800 bg-slate-950 p-4 space-y-3">
                  <p className="text-xs font-semibold uppercase tracking-widest text-slate-400">Acerto do caução</p>
                  <div className="space-y-2 text-sm">
                    <div className="flex justify-between">
                      <span className="text-slate-400">Caução original</span>
                      <span className="text-white">{fmt(guaranteeAmount)}</span>
                    </div>
                    {applyPenaltyToCaucao && penalty > 0 && (
                      <div className="flex justify-between">
                        <span className="text-slate-400">− Multa rescisória</span>
                        <span className="text-rose-400">−{fmt(penalty)}</span>
                      </div>
                    )}
                    {payRentWithCaucao && rentCovered > 0 && (
                      <div className="flex justify-between">
                        <span className="text-slate-400">− Aluguel + água</span>
                        <span className="text-rose-400">−{fmt(rentCovered)}</span>
                      </div>
                    )}
                    {payEnergyWithCaucao && energyCovered > 0 && (
                      <div className="flex justify-between">
                        <span className="text-slate-400">− Energia</span>
                        <span className="text-rose-400">−{fmt(energyCovered)}</span>
                      </div>
                    )}
                    <div className="flex items-center justify-between">
                      <span className="text-slate-400">− Avarias / reparos</span>
                      <input
                        type="number"
                        step="0.01"
                        value={damages}
                        onChange={e => setDamages(Number(e.target.value))}
                        placeholder="0,00"
                        className="h-7 w-28 rounded-md border border-slate-800 bg-slate-900 px-2 text-right text-sm text-white focus:outline-none focus:ring-1 focus:ring-indigo-600"
                      />
                    </div>
                    <div className={`flex justify-between border-t border-slate-800 pt-2 font-semibold ${caucaoBalance >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                      <span>{caucaoBalance >= 0 ? 'A devolver ao inquilino' : 'Saldo devedor do inquilino'}</span>
                      <span>{fmt(Math.abs(caucaoBalance))}</span>
                    </div>
                  </div>
                </div>
              )}
            </div>

            <div className="flex justify-end gap-3 border-t border-slate-800 p-6">
              <button
                onClick={() => { setShowModal(false); setError(null) }}
                disabled={loading}
                className="rounded-md border border-slate-700 px-4 py-2 text-sm text-slate-300 transition hover:text-white disabled:opacity-50"
              >
                Cancelar
              </button>
              <button
                onClick={handleConfirm}
                disabled={loading || loadingData}
                className="rounded-md bg-rose-700 px-4 py-2 text-sm font-medium text-white transition hover:bg-rose-600 disabled:opacity-50"
              >
                {loading ? 'Rescindindo...' : 'Confirmar Rescisão'}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}
