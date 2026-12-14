import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DockerExportDialog } from '../src/components/dialogs/DockerExportDialog';
import { previewDemoDocker } from '../src/demo/projectDocker';
import { embeddedDict, I18nContext, makeTranslator } from '../src/i18n';
import type { OsPanelProject } from '../src/ospanel';
import type { DockerExportOptions } from '../src/projectDocker';

const mocks = vi.hoisted(() => ({
  previewProjectDocker: vi.fn(),
  exportProjectDocker: vi.fn(),
}));
vi.mock('../src/ospanel', async (original) => ({
  ...(await original<typeof import('../src/ospanel')>()),
  ...mocks,
}));

const t = makeTranslator(embeddedDict('en'), embeddedDict('en'));
const project: OsPanelProject = {
  domain: 'example.test',
  path: 'C:\\OSPanel\\home\\example.test',
  type: 'Nginx',
  php: '-',
  ssl: false,
};
const projectIni =
  '[example.test]\nbackend_enabled=on\nnode_engine=Node-24.22.2\nbackend_port=3003\napp_start_command=node server.mjs\n';

function view() {
  return render(
    <I18nContext.Provider value={{ t, lang: 'en', plural: (key) => key }}>
      <DockerExportDialog project={project} onClose={vi.fn()} />
    </I18nContext.Provider>,
  );
}

async function openFile(filename: string) {
  const details = (await screen.findByText(filename, { exact: true })).closest('details');
  expect(details?.open).toBe(false);
  fireEvent.click(details?.querySelector('summary') as HTMLElement);
  expect(details?.open).toBe(true);
  return screen.getByLabelText<HTMLTextAreaElement>(filename);
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.previewProjectDocker.mockImplementation(
    async (_project: OsPanelProject, options: DockerExportOptions) => ({
      ...previewDemoDocker(project, options, projectIni),
      revision: options.source,
    }),
  );
  mocks.exportProjectDocker.mockResolvedValue('.osp-docker/example.test');
});
afterEach(cleanup);

it('opens each file separately and exports only edits that have not been reset', async () => {
  view();
  expect(
    await screen.findByText((_, element) => element?.textContent === t('dockerExport.sourceAppliedHint'), {
      selector: '.ui-info-notice',
    }),
  ).toBeInTheDocument();
  const envBadge = screen.getByText('.env', { selector: '.ui-path-badge' });
  expect(envBadge.closest('li')).toHaveTextContent(t('dockerExport.ports'));
  const compose = await openFile('compose.yaml');
  const nginx = await openFile('nginx.conf');
  expect(await openFile('.gitignore')).toHaveValue('.env\n');
  expect(compose.parentElement?.querySelector('pre .hljs-attr')).toHaveTextContent('services');
  expect(nginx.parentElement?.querySelector('pre .hljs-variable')).toHaveTextContent('$http_upgrade');
  const generatedNginx = nginx.value;
  const comment = '# <example> port override';
  const change = `${comment}\n${compose.value.replace(':-0}:80', ':-8081}:80')}`;

  fireEvent.change(compose, { target: { value: change } });
  const highlighted = compose.parentElement?.querySelector('pre[aria-hidden="true"]');
  expect(highlighted?.querySelector('.hljs-comment')).toHaveTextContent(comment);
  expect(highlighted?.textContent).toBe(`${change}\n`);
  fireEvent.change(nginx, { target: { value: '# edited\n' } });
  fireEvent.click(screen.getAllByRole('button', { name: t('dockerExport.fileReset') })[1]);
  expect(nginx).toHaveValue(generatedNginx);
  expect(screen.getAllByText(t('dockerExport.fileEdited'))).toHaveLength(1);

  fireEvent.click(screen.getByRole('button', { name: t('dockerExport.save') }));
  expect(mocks.exportProjectDocker).toHaveBeenCalledWith(project, { source: 'applied' }, 'applied', {
    'compose.yaml': change,
  });
  expect(await screen.findByRole('status')).toHaveTextContent('.osp-docker/example.test');
});

it('keeps separate drafts by source and keeps a draft visible when its generated file changes', async () => {
  view();
  fireEvent.change(await openFile('compose.yaml'), { target: { value: '# applied draft\n' } });
  const source = screen.getByRole('combobox', { name: t('dockerExport.source') });
  fireEvent.change(source, { target: { value: 'saved' } });
  expect(
    await screen.findByText((_, element) => element?.textContent === t('dockerExport.sourceSavedHint'), {
      selector: '.ui-info-notice',
    }),
  ).toBeInTheDocument();
  expect((await openFile('compose.yaml')).value).not.toContain('# applied draft');
  fireEvent.change(source, { target: { value: 'applied' } });
  expect(await openFile('compose.yaml')).toHaveValue('# applied draft\n');

  mocks.exportProjectDocker.mockRejectedValueOnce(new Error('err.dockerExportChanged'));
  fireEvent.click(screen.getByRole('button', { name: t('dockerExport.save') }));
  expect(await screen.findByRole('alert')).toHaveTextContent(t('err.dockerExportChanged'));
  const fresh = previewDemoDocker(project, { source: 'applied' }, projectIni);
  mocks.previewProjectDocker.mockResolvedValueOnce({
    ...fresh,
    revision: 'new',
    files: { ...fresh.files, 'compose.yaml': '# new generation\n' },
  });
  fireEvent.click(screen.getByRole('button', { name: t('dockerExport.refresh') }));
  expect(await openFile('compose.yaml')).toHaveValue('# applied draft\n');
  expect(screen.getByText(t('dockerExport.fileRefreshed'))).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: t('dockerExport.fileReset') }));
  expect(screen.getByLabelText('compose.yaml')).toHaveValue('# new generation\n');
});
