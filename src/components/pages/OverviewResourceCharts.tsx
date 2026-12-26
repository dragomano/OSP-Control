import { type PointerEvent, type RefObject, useId, useMemo, useState } from 'react';
import { localeTag, useI18n } from '../../i18n';
import { RAM_SAMPLE_INTERVAL_MS, RAM_WINDOW_MS, type RamHistory } from '../../moduleRam';
import type { ModuleRamSample } from '../../ospanel';
import { BYTES_PER_MEGABYTE, formatRam } from '../shared';
import { Input, SectionPanel } from '../ui';
import { OverviewBarList } from './OverviewBars';

const MAX_SAMPLE_GAP = RAM_SAMPLE_INTERVAL_MS * 1.5;

type Reading = { timestamp: number; value: number };
type Point = { timestamp: number; value: number | null };

const connected = (left: Point | undefined, right: Point | undefined) =>
  left &&
  right &&
  left.value !== null &&
  right.value !== null &&
  right.timestamp - left.timestamp <= MAX_SAMPLE_GAP;

function ResourceTimeChart({
  points,
  endTime,
  type,
  waiting,
  selectedTime,
  onSelect,
  onPreview,
  chartRef,
  title,
}: {
  points: Point[];
  title: string;
  endTime: number;
  type: 'ram' | 'cpu';
  waiting: boolean;
  selectedTime?: number | null;
  onSelect?: (time: number | null) => void;
  onPreview?: (time: number | null) => void;
  chartRef?: RefObject<HTMLElement | null>;
}) {
  const { lang, t } = useI18n();
  const id = useId();
  const [hoverTime, setHoverTime] = useState<number | null>(null);
  const startTime = endTime - RAM_WINDOW_MS;
  const readings = points.filter((point): point is Reading => point.value !== null);
  const peak = Math.max(0, ...readings.map(({ value }) => value));
  const step =
    type === 'ram' ? 2 ** Math.max(0, Math.floor(Math.log2(peak / 2))) : Math.max(1, Math.ceil(peak / 4));
  const divisions = Math.max(2, Math.ceil(peak / step));
  const ceiling = divisions * step;
  const scale = Array.from({ length: divisions + 1 }, (_, index) => ceiling - index * step);
  const x = (timestamp: number) => ((timestamp - startTime) / RAM_WINDOW_MS) * 100;
  const y = (value: number) => 100 - (value / ceiling) * 100;
  const path = points
    .map(({ timestamp, value }, index) =>
      value === null
        ? ''
        : `${connected(points[index - 1], points[index]) ? 'L' : 'M'} ${x(timestamp)} ${y(value)}`,
    )
    .join(' ');
  const isolated = points.filter(
    (sample, index): sample is Reading =>
      sample.value !== null && !connected(points[index - 1], sample) && !connected(sample, points[index + 1]),
  );
  const selectedIndex = readings.findIndex(({ timestamp }) => timestamp === selectedTime);
  const sliderIndex = selectedIndex < 0 ? readings.length - 1 : selectedIndex;
  const selected = readings[sliderIndex];
  const marker = readings.find(({ timestamp }) => timestamp === hoverTime) ?? readings[selectedIndex];
  const readout = marker ?? selected;
  const locale = localeTag(lang);
  const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
  const percent = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 });
  const tickTime = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' });
  const readoutTime = new Intl.DateTimeFormat(locale, {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const format = (value: number) =>
    type === 'ram' ? `${number.format(value)} ${t('units.megabyte')}` : percent.format(value / 100);
  const scope = t(type === 'ram' ? 'overview.chartRamScope' : 'overview.chartCpuScope');

  const pointAt = (event: PointerEvent<HTMLDivElement>) => {
    const { left, width } = event.currentTarget.getBoundingClientRect();
    if (width <= 0) return null;
    const time = startTime + ((event.clientX - left) / width) * RAM_WINDOW_MS;
    let nearest: number | null = null;
    let distance = MAX_SAMPLE_GAP / 2;
    for (const { timestamp } of readings) {
      const current = Math.abs(timestamp - time);
      if (current <= distance) {
        nearest = timestamp;
        distance = current;
      }
    }
    return nearest;
  };

  return (
    <SectionPanel
      ref={chartRef}
      className="overview-chart overview-ram-chart"
      aria-labelledby={id}
      tabIndex={chartRef ? -1 : undefined}
    >
      <header className="overview-ram-header">
        <div>
          <h3 id={id}>{title}</h3>
          <p>{scope}</p>
        </div>
        {readout && (
          <div className="overview-ram-readout">
            <strong>{format(readout.value)}</strong>
            <time dateTime={new Date(readout.timestamp).toISOString()}>
              {readoutTime.format(readout.timestamp)}
            </time>
          </div>
        )}
      </header>
      {selected ? (
        <>
          <div className="overview-ram-grid" dir="ltr">
            <div className="overview-ram-y" aria-hidden="true">
              {scale.map((value) => (
                <span key={value}>{format(value)}</span>
              ))}
            </div>
            <div
              className="overview-ram-plot"
              onPointerMove={(event) => {
                const time = pointAt(event);
                setHoverTime(time);
                onPreview?.(time);
              }}
              onPointerLeave={() => {
                setHoverTime(null);
                onPreview?.(null);
              }}
              onPointerDown={(event) => {
                const time = pointAt(event);
                if (time !== null)
                  onSelect?.(
                    time === selectedTime || time === readings[readings.length - 1].timestamp ? null : time,
                  );
              }}
            >
              <svg viewBox="0 0 100 100" preserveAspectRatio="none" role="img" aria-labelledby={`${id}-plot`}>
                <title id={`${id}-plot`}>{scope}</title>
                {scale.map((value) => (
                  <line
                    key={value}
                    x1={0}
                    x2={100}
                    y1={y(value)}
                    y2={y(value)}
                    vectorEffect="non-scaling-stroke"
                  />
                ))}
                <path className="overview-ram-line" d={path} vectorEffect="non-scaling-stroke" />
              </svg>
              {isolated.map(({ timestamp, value }) => (
                <span
                  className="overview-ram-dot"
                  key={timestamp}
                  style={{ left: `${x(timestamp)}%`, top: `${y(value)}%` }}
                  aria-hidden="true"
                />
              ))}
              {marker && (
                <span
                  className="overview-ram-cursor"
                  style={{ left: `${x(marker.timestamp)}%` }}
                  aria-hidden="true"
                >
                  <span className="overview-ram-dot" style={{ top: `${y(marker.value)}%` }} />
                </span>
              )}
            </div>
            <div className="overview-ram-x" aria-hidden="true">
              {[0, 15, 30, 45, 60].map((minute) => (
                <span key={minute}>{tickTime.format(startTime + minute * 60_000)}</span>
              ))}
            </div>
          </div>
          {onSelect && readings.length > 1 && (
            <label className="overview-sample-slider" htmlFor={`${id}-sample`}>
              {t('overview.chartSelectSample')}
              <Input
                id={`${id}-sample`}
                type="range"
                dir="ltr"
                min={0}
                max={readings.length - 1}
                value={sliderIndex}
                aria-valuetext={readoutTime.format(selected.timestamp)}
                onChange={(event) => {
                  const index = Number(event.currentTarget.value);
                  onSelect(index === readings.length - 1 ? null : readings[index].timestamp);
                }}
              />
            </label>
          )}
        </>
      ) : (
        <p className="overview-chart-empty">
          {t(waiting ? 'overview.chartRamWaiting' : 'overview.chartDataUnavailable')}
        </p>
      )}
    </SectionPanel>
  );
}

function ResourceChartPair({
  samples,
  endTime,
  type,
  waiting,
  chartRef,
  group = 'modules',
}: {
  samples: ModuleRamSample[];
  group?: 'modules' | 'addons';
  endTime: number;
  type: 'ram' | 'cpu';
  waiting: boolean;
  chartRef?: RefObject<HTMLElement | null>;
}) {
  const { lang, t } = useI18n();
  const id = useId();
  const [selectedTime, setSelectedTime] = useState<number | null>(null);
  const [previewTime, setPreviewTime] = useState<number | null>(null);
  const isRam = type === 'ram';
  const isAddon = group === 'addons';
  const points = useMemo(
    () =>
      samples.map(({ timestamp, [group]: usage }) => ({
        timestamp,
        value: isRam ? (usage.bytes === null ? null : usage.bytes / BYTES_PER_MEGABYTE) : usage.cpuPercent,
      })),
    [samples, group, isRam],
  );
  const available = points.filter(({ value }) => value !== null);
  const point =
    available.find(({ timestamp }) => timestamp === (previewTime ?? selectedTime)) ??
    available[available.length - 1];
  const usage = samples.find(({ timestamp }) => timestamp === point?.timestamp)?.[group];
  const number = new Intl.NumberFormat(localeTag(lang), { maximumFractionDigits: 1 });
  const time = new Intl.DateTimeFormat(localeTag(lang), {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const values = isRam
    ? usage?.ramByName.map(({ name, bytes }) => ({ label: name, value: bytes }))
    : usage?.cpuByName.map(({ name, percent }) => ({ label: name, value: percent }));
  const rows = (values ?? []).sort(
    (left, right) => right.value - left.value || left.label.localeCompare(right.label),
  );
  const percent = new Intl.NumberFormat(localeTag(lang), { style: 'percent', maximumFractionDigits: 2 });

  const title = isAddon
    ? t(isRam ? 'overview.chartAddonRam' : 'overview.chartAddonCpu')
    : t(isRam ? 'overview.chartRam' : 'overview.chartCpu');
  const rankingTitle = isAddon
    ? t(isRam ? 'overview.chartRamByAddon' : 'overview.chartCpuByAddon')
    : t(isRam ? 'overview.chartRamByModule' : 'overview.chartCpuByModule');
  const idleMessage = isAddon
    ? t(isRam ? 'overview.chartAddonRamNoProcesses' : 'overview.chartAddonCpuIdle')
    : t(isRam ? 'overview.chartRamNoProcesses' : 'overview.chartCpuIdle');

  return (
    <div className="overview-resource-pair">
      <ResourceTimeChart
        chartRef={chartRef}
        title={title}
        points={points}
        endTime={endTime}
        type={type}
        waiting={waiting}
        selectedTime={selectedTime}
        onSelect={setSelectedTime}
        onPreview={setPreviewTime}
      />
      <SectionPanel className="overview-chart overview-resource-ranking" aria-labelledby={id}>
        <h3 id={id}>{rankingTitle}</h3>
        {point && (
          <p>
            <time dateTime={new Date(point.timestamp).toISOString()}>{time.format(point.timestamp)}</time>
          </p>
        )}
        {rows.length ? (
          <OverviewBarList
            rows={rows}
            format={(value) =>
              isRam ? formatRam(value, number, t('units.megabyte')) : percent.format(value / 100)
            }
          />
        ) : (
          <p className="overview-chart-empty">{values ? idleMessage : t('overview.chartDataUnavailable')}</p>
        )}
      </SectionPanel>
    </div>
  );
}

export function OverviewResourceCharts({
  history,
  chartRef,
}: {
  history: RamHistory | null;
  chartRef: RefObject<HTMLElement | null>;
}) {
  const endTime = history?.endTime ?? 0;
  const samples = useMemo(
    () =>
      history?.samples.filter(
        ({ timestamp }) => timestamp >= endTime - RAM_WINDOW_MS && timestamp <= endTime,
      ) ?? [],
    [history, endTime],
  );
  const showAddonRam = samples.some(({ addons }) => (addons.bytes ?? 0) > 0);
  const showAddonCpu = samples.some(
    ({ addons }) => addons.cpuPercent !== null && (addons.cpuPercent > 0 || (addons.bytes ?? 0) > 0),
  );
  return (
    <div className="overview-resource-layout">
      <ResourceChartPair
        samples={samples}
        endTime={endTime}
        type="ram"
        waiting={history?.samples.length === 0}
        chartRef={chartRef}
      />
      <ResourceChartPair
        samples={samples}
        endTime={endTime}
        type="cpu"
        waiting={history !== null && history.samples.length < 2}
      />
      {showAddonRam && (
        <ResourceChartPair group="addons" samples={samples} endTime={endTime} type="ram" waiting={false} />
      )}
      {showAddonCpu && (
        <ResourceChartPair group="addons" samples={samples} endTime={endTime} type="cpu" waiting={false} />
      )}
    </div>
  );
}
