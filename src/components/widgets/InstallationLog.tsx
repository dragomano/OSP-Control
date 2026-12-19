import { stripTerminalColors } from '../shared';
import './installationLog.css';

export function InstallationLog({ label, output, open }: { label: string; output: string; open: boolean }) {
  return (
    <details className="installation-log" open={open}>
      <summary>{label}</summary>
      <pre dir="ltr">{stripTerminalColors(output)}</pre>
    </details>
  );
}
