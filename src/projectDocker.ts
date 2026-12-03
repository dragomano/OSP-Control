export type DockerExportOptions = { source: 'applied' | 'saved'; database?: string };

export type DockerExportModule = {
  name: string;
  image: string;
  profile: string | null;
  exactVersion: boolean;
};

export type DockerExportPreview = {
  revision: string;
  source: DockerExportOptions['source'];
  hasApplied: boolean;
  webRoot: string | null;
  projectRoot: string;
  aliases: string[];
  httpsPort: number | null;
  webServer: DockerExportModule;
  php: DockerExportModule | null;
  phpExtensions: string[];
  node: {
    module: DockerExportModule;
    backendPort: number;
    command: string[] | null;
    packageManager: string | null;
  } | null;
  database: { module: DockerExportModule; name: string | null } | null;
  databaseChoices: string[];
  output: string;
  warnings: { code: string; params?: Record<string, string> }[];
  files: Record<string, string>;
};
