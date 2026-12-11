import { useQuery } from '@tanstack/react-query';
import { useMemo, useRef, useState } from 'react';
import { buildStamp } from '../../buildInfo';
import { endpoints } from '../../api/endpoints';
import {
    cancelMigrateJobs,
    getActiveMigrateJobs,
    getDbtDatNames,
    getDbtMigrations,
    tryReadStringList,
} from '../../api/masterClient';
import { isPlausibleServiceKey, loadServiceKey, saveServiceKey } from '../../api/serviceKey';
import { useAuth } from '../../auth/useAuth';
import { isBlockedByMixedContent } from '../../config/environments';
import {
    OPERATIONS,
    OPERATION_KINDS,
    isPortalOperation,
    isPortalUsageOperation,
    runOperation,
    usesPackTargets,
    validateRequest,
    type OperationKind,
    type OperationRequest,
} from '../../operations/adminOperations';
import {
    formatMigrationLabel,
    groupDbtMigrationNames,
    type DbtMigrationGroups,
} from '../../operations/dbtMigrationNames';
import { confirmLines } from '../../operations/migrationTemplate';
import type { MigrationTemplate } from '../../operations/migrationTemplate';
import { OperationLog } from '../../operations/operationLog';
import { runTemplate } from '../../operations/templateRunner';
import { runQueuedOperation } from '../../operations/queuedOperation';
import type { ActiveMigrateJob } from '../../operations/types';
import { describeActiveJob, resumeJobItems } from './activeJobs';
import { ConfirmDialog } from './ConfirmDialog';
import { CounterBar } from './CounterBar';
import { JobProgressPanel } from './JobProgressPanel';
import { Field, Label, checkboxClass, inputClass, secondaryButtonClass, selectClass } from './formControls';
import { LogPane } from './LogPane';
import { TemplatePanel } from './TemplatePanel';
import { UsagePreview } from './UsagePreview';
import { useOperationLog } from './useOperationLog';

export function ConsolePage() {
    const { environment, user } = useAuth();

    const log = useMemo(() => new OperationLog(), []);
    const snapshot = useOperationLog(log);

    const [kind, setKind] = useState<OperationKind>(OPERATION_KINDS.dbtMigrate);
    const [startText, setStartText] = useState('');
    const [endText, setEndText] = useState('');
    const [isBetweenMode, setIsBetweenMode] = useState(false);

    /**
     * Aralık içinde aynı anda kaç veritabanı işlenecek. Metin olarak tutuluyor: alan boşaltılabilsin,
     * yazarken "1" zorla geri yazılmasın. Sayıya çevirme tek yerde, isteği kurarken.
     */
    const [rangeParallelText, setRangeParallelText] = useState('1');

    /** Aralıkta sık / sabah erken kullanılan paketler önce işlensin. */
    const [rangeOrderByUsage, setRangeOrderByUsage] = useState(false);

    /** Prod onayı bekleyen şablon (onaylanınca çalışır). */
    const [pendingTemplate, setPendingTemplate] = useState<MigrationTemplate | null>(null);

    const [datNames, setDatNames] = useState<string[] | null>(null);
    const [dbtMigrations, setDbtMigrations] = useState<DbtMigrationGroups | null>(null);
    const [dbtMigrationName, setDbtMigrationName] = useState('');
    // EF migration'a bağlı (zaman damgalı) adımlar migrate-all ile kendiliğinden koşar; listede yalnız
    // yeniden çalıştırmak gerekirse gösterilir.
    const [showVersioned, setShowVersioned] = useState(false);

    const [functionName, setFunctionName] = useState('');
    const [docStartDate, setDocStartDate] = useState('');
    const [docEndDate, setDocEndDate] = useState('');
    const [onlyMissing, setOnlyMissing] = useState(true);
    const [withTaxpayers, setWithTaxpayers] = useState(false);
    const [vknText, setVknText] = useState('');

    // Ortam değişince bu bileşen App'te key={environment.key} ile yeniden kurulur; lazy init
    // o yüzden her zaman yürürlükteki ortamın anahtarını okur.
    const [serviceKey, setServiceKey] = useState(() => loadServiceKey(environment.apiBaseUrl));

    const [isRunning, setIsRunning] = useState(false);
    const [isHelperBusy, setIsHelperBusy] = useState(false);
    const [formError, setFormError] = useState('');
    const [isConfirmOpen, setIsConfirmOpen] = useState(false);

    const abortRef = useRef<AbortController | null>(null);

    /**
     * Sunucuda süren işler. Ekran açılır açılmaz sorulur — bu ekranın başka hiçbir yerinde
     * kendiliğinden istek yok, ama burada bilerek var: kullanıcı sürmekte olan bir migration'dan
     * habersizse aynı işi ikinci kez başlatıyor. Okuma ucu, yan etkisi yok.
     *
     * Kendi koşumuz sürerken sorulmaz: o sırada izlemeyi zaten biz yapıyoruz.
     */
    const activeQuery = useQuery({
        queryKey: ['dbt-migrate-active', environment.apiBaseUrl] as const,
        queryFn: ({ signal }) => getActiveMigrateJobs(environment.apiBaseUrl, signal),
        enabled: !isRunning,
        refetchOnWindowFocus: false,
        staleTime: 15_000,
    });

    const activeJobs: ActiveMigrateJob[] = activeQuery.data?.jobs ?? [];

    const selected = OPERATIONS.find((d) => d.kind === kind);
    const isMixedContentBlocked = isBlockedByMixedContent(environment);

    // Portal işlemleri [Authorize] altında (Login.Api belirteci); geri kalan hepsi master/dbtRenewal
    // uçlarına gider ve servis anahtarı ister.
    const needsServiceKey = usesPackTargets(kind);

    // Hangi alanın hangi işlemde anlamı var. Görünmeyen bir alanın değeri yine gönderilmez;
    // doğrulama da işleme göre çalışır (bkz. validateRequest).
    const usesStart = usesPackTargets(kind);
    const usesRange =
        usesStart && kind !== OPERATION_KINDS.migrationHistory && kind !== OPERATION_KINDS.migrationTracking;
    const usesBetweenMode = kind === OPERATION_KINDS.migrate || kind === OPERATION_KINDS.dbtMigrate;
    const usesMigrationName = kind === OPERATION_KINDS.dbtMigrate || kind === OPERATION_KINDS.migrationTracking;
    const usesFunctionName = kind === OPERATION_KINDS.functionRenew;
    const isPortal = isPortalOperation(kind);
    const usesDocDates = kind === OPERATION_KINDS.updateSalerId || isPortal;
    const isScan =
        kind === OPERATION_KINDS.portalEBookScan ||
        kind === OPERATION_KINDS.portalEBelgeScan ||
        kind === OPERATION_KINDS.portalRestScan ||
        kind === OPERATION_KINDS.portalRestEBookScan;
    const usesTaxpayerList = isPortal && !isScan;
    const usesVknList = isPortalUsageOperation(kind);
    const usesOnlyMissing = kind === OPERATION_KINDS.migrationTracking;

    const migrationCount = dbtMigrations
        ? dbtMigrations.standalone.length + (showVersioned ? dbtMigrations.versioned.length : 0)
        : 0;

    const startHint =
        kind === OPERATION_KINDS.migrationHistory
            ? 'tam paket no (0 = Dbt_Temp)'
            : kind === OPERATION_KINDS.migrationTracking
              ? 'paket ön eki (0 = Dbt_Temp)'
              : '0 = Dbt_Temp';

    // Portal taramasında paket yok; onayda dönem yazdırılır.
    const confirmRange = isPortal
        ? `${docStartDate.slice(0, 7)}/${docEndDate.slice(0, 7)}`
        : endText.trim() && usesRange
          ? `${startText.trim()}-${endText.trim()}`
          : startText.trim();

    async function loadDatNames() {
        if (!startText.trim()) {
            setFormError('Önce Start kutusuna paket ön ekini yazın.');

            return;
        }

        setIsHelperBusy(true);
        setFormError('');
        log.reset();
        log.setOperation(`Db adları - ${endpoints.dbtDatNames(environment.apiBaseUrl, startText.trim())}`);

        const result = await getDbtDatNames(environment.apiBaseUrl, startText.trim());
        const names = result.isSuccess ? tryReadStringList(result.content) : null;

        if (!names || names.length === 0) {
            log.addLine('datNames not reading !..');
            log.addError(result.error || `Status Code: ${result.status}`);
            log.setStatus('Db adları okunamadı', 'failed');
            log.flushNow();
            setIsHelperBusy(false);

            return;
        }

        const sorted = [...names].sort();
        const min = sorted[0];
        const max = sorted[sorted.length - 1];

        setDatNames(names);
        setStartText(min.replace('Dbt_', ''));
        setEndText(max.replace('Dbt_', ''));

        log.addLine('DatNames ok');
        log.addLine(` Min : ${min}`);
        log.addLine(` Max : ${max}`);
        log.addLine(`Count : ${names.length}`);
        log.setStatus(`Db adları okundu - ${names.length} adet`, 'succeeded');
        log.flushNow();

        setIsHelperBusy(false);
    }

    async function loadDbtMigrations() {
        setIsHelperBusy(true);
        setFormError('');
        log.reset();
        log.setOperation(`Dbt migration adları - ${endpoints.dbtMigrations(environment.apiBaseUrl)}`);

        const result = await getDbtMigrations(environment.apiBaseUrl);
        const names = result.isSuccess ? tryReadStringList(result.content) : null;

        if (!names || names.length === 0) {
            log.addLine('dbt migrations not reading !..');
            log.addError(result.error || `Status Code: ${result.status}`);
            log.setStatus('Dbt migration adları okunamadı', 'failed');
            log.flushNow();
            setIsHelperBusy(false);

            return;
        }

        const groups = groupDbtMigrationNames(names);

        setDbtMigrations(groups);
        // Sürüm migration'ları varsayılan olarak listede yok: hiçbir adım kendiliğinden seçili gelmez.
        // "EF migration'a bağlı olanları göster" açıksa en güncel sürüm migration'ı hazır seçilir.
        setDbtMigrationName(showVersioned ? groups.latest : '');

        log.addLine(`Dbt migrations ok - ${names.length} adet`);
        log.addLine(`Sürüm migration'ı : ${groups.versioned.length}`);
        log.addLine(`Bağımsız işlem    : ${groups.standalone.length}`);
        log.addLine(`En güncel sürüm   : ${groups.latest || '(yok)'}`);
        log.setStatus(`Dbt migration adları okundu - ${names.length} adet`, 'succeeded');
        log.flushNow();

        setIsHelperBusy(false);
    }

    function buildRequest(signal: AbortSignal): OperationRequest {
        return {
            apiBaseUrl: environment.apiBaseUrl,
            log,
            operationName: selected?.name ?? '',
            startText,
            endText: usesRange ? endText : '',
            datNames,
            isBetweenMode: usesBetweenMode && isBetweenMode,
            rangeParallel: Math.min(5, Math.max(1, Number.parseInt(rangeParallelText, 10) || 1)),
            rangeOrderByUsage,
            dbtMigrationName,
            functionName,
            docStartDate,
            docEndDate,
            onlyMissing,
            withTaxpayers: usesTaxpayerList && withTaxpayers,
            token: user?.lat ?? '',
            vknText: usesVknList ? vknText : '',
            signal,
        };
    }

    function handleRunClick() {
        const validationError = validateRequest(kind, buildRequest(new AbortController().signal));

        if (validationError) {
            setFormError(validationError);

            return;
        }

        setFormError('');

        // Salt okuma işlemlerinde onay istenmez — yoksa onay refleks hâline gelir ve
        // gerçekten tehlikeli işlemde de düşünmeden onaylanır.
        if (environment.requiresConfirmation && !selected?.isReadOnly) {
            setIsConfirmOpen(true);

            return;
        }

        void start();
    }

    async function start() {
        setIsConfirmOpen(false);

        const controller = new AbortController();

        abortRef.current = controller;
        setIsRunning(true);
        log.reset();

        try {
            await runOperation(kind, buildRequest(controller.signal));
        } finally {
            abortRef.current = null;
            setIsRunning(false);
        }
    }

    /** Şablonu başlatır; Prod'da önce tek onay (yazılan metin PROD). */
    function handleTemplateRun(template: MigrationTemplate) {
        if (environment.requiresConfirmation) {
            setPendingTemplate(template);

            return;
        }

        void startTemplate(template);
    }

    async function startTemplate(template: MigrationTemplate) {
        setPendingTemplate(null);

        const controller = new AbortController();

        abortRef.current = controller;
        setIsRunning(true);
        log.reset();
        log.setOperation(`Şablon: ${template.name}`);

        try {
            await runTemplate(template, buildRequest(controller.signal), runOperation);
        } finally {
            abortRef.current = null;
            setIsRunning(false);
        }
    }

    /** Sunucuda süren işleri devralıp izlemeye başlar; yeni iş kuyruğa alınmaz. */
    async function resumeActive() {
        const controller = new AbortController();

        abortRef.current = controller;
        setIsRunning(true);
        log.reset();

        try {
            await runQueuedOperation({
                apiBaseUrl: environment.apiBaseUrl,
                log,
                operationName: 'Süren işler',
                headerText: `${activeJobs.length} iş devralındı`,
                targets: [],
                buildEnqueueUrl: () => '',
                resumeJobs: resumeJobItems(activeJobs),
                signal: controller.signal,
            });
        } finally {
            abortRef.current = null;
            setIsRunning(false);

            void activeQuery.refetch();
        }
    }

    /** Kuyrukta bekleyenleri düşürür; koşmakta olan iş yarıda kesilemez. */
    async function cancelQueued() {
        const queued = activeJobs.filter((d) => d.state !== 'Processing');

        setIsHelperBusy(true);
        log.reset();
        log.setStatus('Kuyruk iptal ediliyor', 'running');

        const result = await cancelMigrateJobs(
            environment.apiBaseUrl,
            queued.map((d) => d.jobId),
        );

        if (result === null) {
            log.addError('Kuyruk iptal edilemedi - sunucuya ulaşılamadı');
            log.setStatus('Kuyruk iptal edilemedi', 'failed');
        } else {
            log.addLine(`${result.deletedCount} iş kuyruktan düşürüldü`);

            if (result.runningCount > 0) {
                log.addLine(
                    `${result.runningCount} iş koşuyordu: Hangfire kaydı silindi ama veritabanındaki migration bitene kadar sürer`,
                );
            }

            log.setStatus(`Kuyruk iptal edildi - ${result.deletedCount} iş düştü`, 'succeeded');
        }

        log.flushNow();
        setIsHelperBusy(false);

        void activeQuery.refetch();
    }

    function handleStop() {
        abortRef.current?.abort();
    }

    return (
        <div className="safe-bottom safe-x mx-auto flex h-full max-w-6xl flex-col gap-4 pt-4 lg:flex-row">
            <div className="w-full shrink-0 space-y-4 lg:w-80 lg:overflow-y-auto">
                {!isRunning && activeJobs.length > 0 && (
                    <section className="rounded-2xl border border-sky-300 bg-sky-50 p-4 dark:border-sky-800 dark:bg-sky-950">
                        <p className="text-sm font-bold text-sky-900 dark:text-sky-100">
                            Sunucuda {activeJobs.length} migration işi var
                        </p>
                        <p className="mt-0.5 text-xs text-sky-900 dark:text-sky-200">
                            {activeQuery.data?.processingCount ?? 0} koşuyor,{' '}
                            {activeQuery.data?.enqueuedCount ?? 0} kuyrukta. Yeni iş başlatmadan önce bunları
                            kontrol edin — aynı paketi ikinci kez başlatmayın.
                        </p>

                        <ul className="mt-2 space-y-1">
                            {activeJobs.slice(0, 6).map((job) => (
                                <li
                                    key={job.jobId}
                                    className="font-mono text-[11px] text-sky-900 dark:text-sky-200"
                                >
                                    {describeActiveJob(job)}
                                </li>
                            ))}
                            {activeJobs.length > 6 && (
                                <li className="font-mono text-[11px] text-sky-700 dark:text-sky-300">
                                    … ve {activeJobs.length - 6} iş daha
                                </li>
                            )}
                        </ul>

                        <div className="mt-3 flex flex-wrap gap-2">
                            <button
                                type="button"
                                onClick={() => void resumeActive()}
                                disabled={isHelperBusy}
                                className="rounded-lg bg-sky-700 px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-sky-600 disabled:opacity-50"
                            >
                                Takibi devral
                            </button>

                            <button
                                type="button"
                                onClick={() => void cancelQueued()}
                                disabled={isHelperBusy || (activeQuery.data?.enqueuedCount ?? 0) === 0}
                                className="rounded-lg border border-sky-700 px-3 py-1.5 text-xs font-semibold text-sky-800 transition hover:bg-sky-100 disabled:opacity-40 dark:text-sky-200 dark:hover:bg-sky-900"
                            >
                                Kuyruğu iptal et
                            </button>

                            <button
                                type="button"
                                onClick={() => void activeQuery.refetch()}
                                disabled={activeQuery.isFetching}
                                className="rounded-lg px-3 py-1.5 text-xs font-medium text-sky-800 transition hover:bg-sky-100 disabled:opacity-40 dark:text-sky-200 dark:hover:bg-sky-900"
                            >
                                {activeQuery.isFetching ? 'Yenileniyor…' : 'Yenile'}
                            </button>
                        </div>
                    </section>
                )}

                <section className="space-y-4 rounded-2xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
                    <Field>
                        <Label>İşlem</Label>
                        <select
                            value={kind}
                            disabled={isRunning}
                            onChange={(e) => setKind(Number(e.target.value) as OperationKind)}
                            className={selectClass}
                        >
                            {OPERATIONS.map((operation) => (
                                <option key={operation.kind} value={operation.kind}>
                                    {operation.name}
                                </option>
                            ))}
                        </select>
                        {selected && (
                            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                                {selected.description}
                                {selected.isReadOnly && ' · salt okuma'}
                            </p>
                        )}
                    </Field>

                    {needsServiceKey && (
                        <Field>
                            <Label htmlFor="service-key">Servis anahtarı</Label>
                            <input
                                id="service-key"
                                type="password"
                                autoComplete="off"
                                value={serviceKey}
                                disabled={isRunning}
                                onChange={(e) => {
                                    setServiceKey(e.target.value);
                                    saveServiceKey(environment.apiBaseUrl, e.target.value);
                                }}
                                placeholder="X-Svc-Key"
                                className={`${inputClass} font-mono`}
                            />
                            {isPlausibleServiceKey(serviceKey) ? (
                                <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                                    {environment.name} için bu cihazda saklandı. Doğruluğunu yalnız sunucu bilir —
                                    yanlışsa istekler 404 döner.
                                </p>
                            ) : (
                                <p className="mt-1 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200">
                                    Bakım uçları 13.10.2026'dan beri servis anahtarı istiyor. Anahtarsız istek{' '}
                                    <b>404</b> döner, uç yokmuş gibi görünür. Sunucudaki karşılığı{' '}
                                    <code>ServiceKeys:Admin</code>. Yalnız bu cihazda saklanır; depoya ve APK'ye girmez.
                                </p>
                            )}
                        </Field>
                    )}

                    {usesStart && (
                    <div className={usesRange ? 'grid grid-cols-2 gap-2' : ''}>
                        <Field>
                            <Label htmlFor="start">Start</Label>
                            <input
                                id="start"
                                inputMode="numeric"
                                value={startText}
                                disabled={isRunning}
                                onChange={(e) => setStartText(e.target.value)}
                                placeholder={startHint}
                                className={`${inputClass} font-mono`}
                            />
                        </Field>

                        {usesRange && (
                            <Field>
                                <Label htmlFor="end">End</Label>
                                <input
                                    id="end"
                                    inputMode="numeric"
                                    value={endText}
                                    disabled={isRunning}
                                    onChange={(e) => setEndText(e.target.value)}
                                    placeholder="boş = ön ek"
                                    className={`${inputClass} font-mono`}
                                />
                            </Field>
                        )}
                    </div>
                    )}

                    {usesStart && !usesRange && (
                        <p className="-mt-2 text-xs text-slate-500 dark:text-slate-400">
                            Bu işlemde End kutusu kullanılmaz.
                        </p>
                    )}

                    {usesRange && (
                        <button
                            type="button"
                            onClick={loadDatNames}
                            disabled={isRunning || isHelperBusy}
                            className={secondaryButtonClass}
                        >
                            Db adlarını getir{datNames ? ` (${datNames.length})` : ''}
                        </button>
                    )}

                    {usesBetweenMode && (
                        <label className="flex items-start gap-2 text-sm text-slate-700 dark:text-slate-300">
                            <input
                                type="checkbox"
                                checked={isBetweenMode}
                                disabled={isRunning}
                                onChange={(e) => setIsBetweenMode(e.target.checked)}
                                className={checkboxClass}
                            />
                            <span>
                                Aralık modu
                                <span className="block text-xs text-slate-500 dark:text-slate-400">
                                    Paket başına iş yerine aralık için sıralı iş. Ağır migration'larda kullanın.
                                </span>
                            </span>
                        </label>
                    )}

                    {usesBetweenMode && isBetweenMode && (
                        <Field>
                            <Label htmlFor="range-parallel">Eşzamanlı db</Label>
                            <input
                                id="range-parallel"
                                inputMode="numeric"
                                value={rangeParallelText}
                                disabled={isRunning}
                                onChange={(e) => setRangeParallelText(e.target.value)}
                                placeholder="1"
                                className={`${inputClass} font-mono`}
                            />
                            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                                Aynı anda kaç veritabanı işlensin; biten bittikçe sıradaki alınır. Kuyruğa yine
                                tek iş girer. Varsayılan 1 (sırayla), en çok 5.
                            </p>
                        </Field>
                    )}

                    {usesBetweenMode && isBetweenMode && (
                        <div className="space-y-2">
                            <label className="flex items-start gap-2 text-sm text-slate-700 dark:text-slate-300">
                                <input
                                    type="checkbox"
                                    checked={rangeOrderByUsage}
                                    disabled={isRunning}
                                    onChange={(e) => setRangeOrderByUsage(e.target.checked)}
                                    className={checkboxClass}
                                />
                                <span>
                                    Kullanım önceliği
                                    <span className="block text-xs text-slate-500 dark:text-slate-400">
                                        Sık ve sabah erken kullanılan paketler önce işlenir, kullanılmayanlar numara
                                        sırasıyla sona kalır. Eşzamanlı db ile: önce öncelikliler biter.
                                    </span>
                                </span>
                            </label>

                            {rangeOrderByUsage && (
                                <UsagePreview
                                    apiBaseUrl={environment.apiBaseUrl}
                                    startText={startText}
                                    endText={endText}
                                    disabled={isRunning}
                                />
                            )}
                        </div>
                    )}

                    {usesMigrationName && (
                        <Field>
                            <Label htmlFor="migrationName">
                                Dbt Migrate Name
                                {migrationCount > 0 ? ` (${migrationCount})` : ' — önce listeyi getirin'}
                            </Label>
                            {/*
                                Serbest metin değil açılır liste: elle yazılan hatalı bir ad, binlerce
                                veritabanında boşa koşan iş üretir ve değerin zaten sunucu listesinde
                                olması gerekir.

                                İki grup ayrı: sürüm migration'larının kronolojik sırası vardır
                                (yeniden eskiye), bağımsız bakım işlemlerinin yoktur.
                            */}
                            <select
                                id="migrationName"
                                value={dbtMigrationName}
                                disabled={isRunning || migrationCount === 0}
                                onChange={(e) => setDbtMigrationName(e.target.value)}
                                className={`${selectClass} font-mono text-xs`}
                            >
                                <option value="">—</option>
                                {dbtMigrations && showVersioned && dbtMigrations.versioned.length > 0 && (
                                    <optgroup label="EF migration'a bağlı (yeniden eskiye)">
                                        {dbtMigrations.versioned.map((name) => (
                                            <option key={name} value={name}>
                                                {formatMigrationLabel(name)}
                                            </option>
                                        ))}
                                    </optgroup>
                                )}
                                {dbtMigrations && dbtMigrations.standalone.length > 0 && (
                                    <optgroup label="Bağımsız işlemler">
                                        {dbtMigrations.standalone.map((name) => (
                                            <option key={name} value={name}>
                                                {name}
                                            </option>
                                        ))}
                                    </optgroup>
                                )}
                            </select>
                            <label className="mt-2 flex items-start gap-2 text-xs text-slate-600 dark:text-slate-300">
                                <input
                                    type="checkbox"
                                    className="mt-0.5"
                                    checked={showVersioned}
                                    disabled={isRunning}
                                    onChange={(e) => {
                                        setShowVersioned(e.target.checked);

                                        // Gizlenen bir sürüm adımı seçili kalmasın.
                                        if (!e.target.checked && dbtMigrations?.versioned.includes(dbtMigrationName)) {
                                            setDbtMigrationName('');
                                        }
                                    }}
                                />
                                <span>
                                    EF migration'a bağlı adımları da göster
                                    {dbtMigrations ? ` (${dbtMigrations.versioned.length})` : ''} — normalde migrate ile
                                    kendiliğinden koşar; yalnız yeniden çalıştırmak için.
                                </span>
                            </label>
                            <button
                                type="button"
                                onClick={loadDbtMigrations}
                                disabled={isRunning || isHelperBusy}
                                className={`mt-2 ${secondaryButtonClass}`}
                            >
                                Dbt migration listesini getir
                            </button>
                        </Field>
                    )}

                    {usesFunctionName && (
                        <Field>
                            <Label htmlFor="functionName">Function Name</Label>
                            {/*
                                Serbest metin, bilerek: master/get-res-functions hem Test hem Prod'da boş
                                dizi dönüyor. Açılır listeye çevirmek bu işlemi kullanılamaz hâle getirirdi.
                            */}
                            <input
                                id="functionName"
                                value={functionName}
                                disabled={isRunning}
                                onChange={(e) => setFunctionName(e.target.value)}
                                placeholder="örn. SetCardTotalFunctions"
                                className={`${inputClass} font-mono text-xs`}
                            />
                        </Field>
                    )}

                    {usesDocDates && (
                        <div className="grid grid-cols-2 gap-2">
                            <Field>
                                <Label htmlFor="docStart">{isPortal ? 'Başlangıç' : 'Evrak başlangıç'}</Label>
                                {/*
                                    type="date" bilerek: değer her zaman yyyy-MM-dd üretir. Sunucu tarafında
                                    DateTime.Parse(orderStartDate) kültüre bağlı çalışıyor; "01.09.2026" gibi
                                    yerel biçim gönderilirse ay/gün karışabilir ya da parse hatası alınır.
                                */}
                                <input
                                    id="docStart"
                                    type="date"
                                    value={docStartDate}
                                    disabled={isRunning}
                                    onChange={(e) => setDocStartDate(e.target.value)}
                                    className={inputClass}
                                />
                            </Field>
                            <Field>
                                <Label htmlFor="docEnd">{isPortal ? 'Bitiş' : 'Evrak bitiş'}</Label>
                                <input
                                    id="docEnd"
                                    type="date"
                                    value={docEndDate}
                                    disabled={isRunning}
                                    onChange={(e) => setDocEndDate(e.target.value)}
                                    className={inputClass}
                                />
                            </Field>
                        </div>
                    )}

                    {usesVknList && (
                        <Field>
                            <Label htmlFor="vkns">VKN/TCKN (boş = tümü)</Label>
                            <textarea
                                id="vkns"
                                rows={2}
                                value={vknText}
                                disabled={isRunning}
                                onChange={(e) => setVknText(e.target.value)}
                                placeholder="virgül ya da boşlukla ayırın"
                                className={`${inputClass} font-mono text-xs`}
                            />
                            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                                {isScan
                                    ? 'Aylar tarih kutularından alınır: başlangıç ayının 1’i → bitiş ayının son günü.'
                                    : 'Rapor ay ay toplar; satırların tamamı Excel dosyası olarak iner.'}
                            </p>
                        </Field>
                    )}

                    {usesOnlyMissing && (
                        <label className="flex items-start gap-2 text-sm text-slate-700 dark:text-slate-300">
                            <input
                                type="checkbox"
                                checked={onlyMissing}
                                disabled={isRunning}
                                onChange={(e) => setOnlyMissing(e.target.checked)}
                                className={checkboxClass}
                            />
                            <span>
                                Yalnız eksik/hatalı paketler
                                <span className="block text-xs text-slate-500 dark:text-slate-400">
                                    Kapalıysa taranan tüm paketler listelenir.
                                </span>
                            </span>
                        </label>
                    )}

                    {usesTaxpayerList && (
                        <label className="flex items-start gap-2 text-sm text-slate-700 dark:text-slate-300">
                            <input
                                type="checkbox"
                                checked={withTaxpayers}
                                disabled={isRunning}
                                onChange={(e) => setWithTaxpayers(e.target.checked)}
                                className={checkboxClass}
                            />
                            <span>
                                Mükellef listesi
                                <span className="block text-xs text-slate-500 dark:text-slate-400">
                                    Açıksa mükellef bazında adetler de yazılır (binlerce satır olabilir).
                                </span>
                            </span>
                        </label>
                    )}

                    {isMixedContentBlocked && (
                        <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200">
                            Konsol https, servis http — tarayıcı bu çağrıları engelleyecek.
                        </p>
                    )}

                    {formError && (
                        <p
                            role="alert"
                            className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200"
                        >
                            {formError}
                        </p>
                    )}

                    <div className="flex gap-2">
                        <button
                            type="button"
                            onClick={handleRunClick}
                            disabled={isRunning || isHelperBusy}
                            className={[
                                'flex-1 rounded-lg px-4 py-2.5 text-sm font-semibold text-white transition disabled:opacity-50',
                                environment.requiresConfirmation && !selected?.isReadOnly
                                    ? 'bg-red-600 hover:bg-red-500'
                                    : 'bg-sky-600 hover:bg-sky-500',
                            ].join(' ')}
                        >
                            Çalıştır
                        </button>
                        <button
                            type="button"
                            onClick={handleStop}
                            disabled={!isRunning}
                            title="Yalnız yeni iş kuyruğa almayı durdurur; sunucuda koşan işler iptal edilmez."
                            className="rounded-lg border border-slate-300 px-4 py-2.5 text-sm font-semibold text-slate-700 transition hover:bg-slate-100 disabled:opacity-40 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                        >
                            Durdur
                        </button>
                    </div>

                    {isRunning && !selected?.isReadOnly && (
                        <p className="text-xs text-slate-500 dark:text-slate-400">
                            "Durdur" yalnız yeni iş kuyruğa almayı durdurur; sunucuda koşan işler iptal edilmez,
                            izleme onlar bitene kadar sürer.
                        </p>
                    )}
                </section>

                <TemplatePanel
                    isRunning={isRunning}
                    requiresConfirmation={environment.requiresConfirmation}
                    migrationNames={
                        dbtMigrations
                            ? [...dbtMigrations.standalone, ...(showVersioned ? dbtMigrations.versioned : [])]
                            : ['ModelIndexes']
                    }
                    envKey={environment.key}
                    onRun={handleTemplateRun}
                />

                <section className="rounded-2xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
                    <CounterBar
                        counters={snapshot.counters}
                        state={snapshot.state}
                        statusText={snapshot.statusText}
                        variant={selected?.isReadOnly ? 'report' : 'queue'}
                    />
                </section>

                <JobProgressPanel jobs={snapshot.jobs} />

                <p className="pb-2 text-center font-mono text-[11px] text-slate-400 dark:text-slate-600">
                    {buildStamp()}
                </p>
            </div>

            <LogPane
                lines={snapshot.lines}
                errors={snapshot.errors}
                operation={snapshot.operation}
                isRunning={isRunning}
            />

            {pendingTemplate && (
                <ConfirmDialog
                    title="Prod ortamında şablon çalışacak"
                    summary={[...confirmLines(pendingTemplate), `Servis : ${environment.apiBaseUrl}`]}
                    requiredText="PROD"
                    onConfirm={() => void startTemplate(pendingTemplate)}
                    onCancel={() => setPendingTemplate(null)}
                />
            )}

            {isConfirmOpen && (
                <ConfirmDialog
                    title="Prod ortamında işlem başlatılacak"
                    summary={[
                        `İşlem : ${selected?.name ?? ''}`,
                        isPortal
                            ? `Dönem : ${confirmRange}${vknText.trim() ? ` · VKN: ${vknText.trim()}` : ' · tüm mükellefler'}`
                            : `Paket : ${confirmRange}${isBetweenMode && usesBetweenMode ? ' (aralık modu)' : ''}`,
                        ...(usesMigrationName ? [`Migration : ${dbtMigrationName}`] : []),
                        ...(usesFunctionName ? [`Fonksiyon : ${functionName}`] : []),
                        ...(usesDocDates ? [`Evrak : ${docStartDate} → ${docEndDate}`] : []),
                        `Servis : ${environment.apiBaseUrl}`,
                    ]}
                    requiredText={confirmRange}
                    onConfirm={() => void start()}
                    onCancel={() => setIsConfirmOpen(false)}
                />
            )}
        </div>
    );
}
