<?php

declare(strict_types=1);

use Joomla\CMS\Factory;
use Joomla\CMS\Http\HttpFactory;
use Joomla\CMS\Installer\Installer;
use Joomla\CMS\Installer\InstallerHelper;
use Joomla\CMS\Table\Extension;
use Joomla\CMS\Updater\Update;
use Joomla\Console\Application;
use Joomla\Console\Command\AbstractCommand;
use Joomla\Database\DatabaseInterface;
use Joomla\Registry\Registry;
use Symfony\Component\Console\Input\InputInterface;
use Symfony\Component\Console\Output\OutputInterface;

const PREFERRED_LANGUAGE_TAGS = ['ar' => 'ar-AA', 'be' => 'be-BY', 'es' => 'es-ES', 'ru' => 'ru-RU', 'uk' => 'uk-UA'];

function runLanguageCommand(string $root, string $language): never
{
    // Start the installed CMS in a separate PHP process so it does not inherit the installer's container.
    define('_JEXEC', 1);
    define('JPATH_BASE', $root);
    require $root . '/includes/defines.php';
    require $root . '/includes/framework.php';

    $container = Factory::getContainer();
    $container->alias('session', 'session.cli')
        ->alias('JSession', 'session.cli')
        ->alias(Joomla\CMS\Session\Session::class, 'session.cli')
        ->alias(Joomla\Session\Session::class, 'session.cli')
        ->alias(Joomla\Session\SessionInterface::class, 'session.cli');
    $_SERVER['argv'] = [__FILE__, 'osp:install-language', '--no-interaction'];
    $_SERVER['argc'] = count($_SERVER['argv']);
    $app = $container->get(Application::class);
    Factory::$application = $app;
    $app->addCommand(new class ($language) extends AbstractCommand {
        public function __construct(private readonly string $language)
        {
            parent::__construct('osp:install-language');
        }

        protected function doExecute(InputInterface $input, OutputInterface $output): int
        {
            return installLanguage($this->language) ? 0 : 1;
        }
    });
    $app->execute();
    exit(1);
}

function resolveLanguage(string $language): ?array
{
    $response = (new HttpFactory())->getHttp()->get('https://update.joomla.org/language/translationlist_6.xml', [], 12);
    if ($response->getStatusCode() !== 200) {
        return null;
    }
    $catalog = simplexml_load_string((string) $response->getBody(), options: LIBXML_NONET);
    if ($catalog === false) {
        return null;
    }

    $base = explode('-', $language, 2)[0];
    $preferred = PREFERRED_LANGUAGE_TAGS[$base] ?? null;
    $fallback = null;
    foreach ($catalog->extension as $extension) {
        if (!preg_match('/^pkg_([a-z]{2,3}(?:-[a-z0-9]{2,8})+)$/iD', (string) $extension['element'], $match)) {
            continue;
        }
        $tag = $match[1];
        $detailsUrl = (string) $extension['detailsurl'];
        if (!str_starts_with($detailsUrl, 'https://update.joomla.org/')) {
            continue;
        }
        if (strcasecmp($tag, $language) === 0) {
            return [$tag, $detailsUrl];
        }
        if (str_starts_with(strtolower($tag), $base . '-') && ($fallback === null || $tag === $preferred)) {
            $fallback = [$tag, $detailsUrl];
        }
    }
    return $base === 'en' ? null : $fallback;
}

function installLanguage(string $language): bool
{
    $translation = resolveLanguage($language);
    if ($translation === null) {
        return false;
    }
    [$tag, $detailsUrl] = $translation;
    $app = Factory::getApplication();
    $db = Factory::getContainer()->get(DatabaseInterface::class);
    $update = new Update();
    if (!$update->loadFromXml($detailsUrl)) {
        return false;
    }
    $url = trim($update->downloadurl->_data ?? '');
    if (!str_starts_with($url, 'https://')) {
        return false;
    }
    $name = InstallerHelper::downloadPackage($url);
    if (!$name) {
        return false;
    }

    $zip = $app->get('tmp_path') . '/' . basename($name);
    $package = false;
    try {
        if (InstallerHelper::isChecksumValid($zip, $update) !== InstallerHelper::HASH_VALIDATED) {
            return false;
        }
        $package = InstallerHelper::unpack($zip);
        $installer = new Installer();
        $installer->setDatabase($db);
        if (($package['type'] ?? null) !== 'package' || !$installer->install($package['extractdir'])) {
            return false;
        }
    } finally {
        InstallerHelper::cleanupInstall($zip, $package['extractdir'] ?? null);
    }

    foreach ([JPATH_SITE, JPATH_ADMINISTRATOR] as $client) {
        if (!is_file($client . "/language/{$tag}/langmetadata.xml")) {
            return false;
        }
    }
    $languages = new Extension($db);
    if (!$languages->load(['type' => 'component', 'element' => 'com_languages', 'client_id' => 1])) {
        return false;
    }
    $params = new Registry($languages->params);
    $params->set('site', $tag);
    $params->set('administrator', $tag);
    $languages->params = (string) $params;
    return $languages->check() && $languages->store();
}

if (PHP_SAPI !== 'cli') {
    exit(1);
}

$root = getcwd() . DIRECTORY_SEPARATOR . 'public';
if ($argc === 3 && $argv[1] === '--install-language' && preg_match('/^[a-z][a-z0-9-]{1,7}$/D', $argv[2])) {
    runLanguageCommand($root, $argv[2]);
}
if ($argc !== 2) {
    exit(1);
}

$request = json_decode(file_get_contents($argv[1]), true, 512, JSON_THROW_ON_ERROR);
$language = strtolower(str_replace('_', '-', $request['language'] ?? 'en'));
$installer = $root . '/installation/joomla.php';
$host = $request['dbHost'];
$endpoint = (str_contains($host, ':') ? '[' . $host . ']' : $host) . ':' . $request['dbPort'];

// Joomla writes absolute paths while staging. Keep these paths relative to the
// installed configuration so they still work after the project is published.
register_shutdown_function(static function () use ($root, $language): void {
    $path = $root . '/configuration.php';
    if (!is_file($path)) {
        return;
    }

    $config = file_get_contents($path);
    if ($config === false) {
        exit(1);
    }
    foreach (['log_path' => '/administrator/logs', 'tmp_path' => '/tmp'] as $property => $directory) {
        $config = preg_replace_callback(
            '/^([ \t]*public \$' . $property . '[ \t]*=[ \t]*).*;\r?$/m',
            static fn (array $match): string => $match[1] . '__DIR__ . ' . var_export($directory, true) . ';',
            $config,
            -1,
            $replacements,
        );
        if ($config === null || $replacements !== 1) {
            exit(1);
        }
    }

    if (file_put_contents($path, $config) !== strlen($config)) {
        exit(1);
    }

    // Language downloads are optional. Keep the completed English site if this step fails.
    if (!in_array($language, ['en', 'en-gb'], true) && function_exists('proc_open') && !is_dir($root . '/installation')) {
        $command = [PHP_BINARY];
        if ($ini = php_ini_loaded_file()) {
            array_push($command, '-c', $ini);
        }
        array_push($command, '-d', 'default_socket_timeout=12', '-d', 'max_execution_time=40');
        array_push($command, __FILE__, '--install-language', $language);
        $process = proc_open($command, [STDIN, STDOUT, STDERR], $pipes, options: ['bypass_shell' => true]);
        if (is_resource($process)) {
            proc_close($process);
        }
    }
});

// Supply Joomla's documented CLI options inside PHP. The operating system
// process arguments contain only the paths to this script and the request.
$argv = $_SERVER['argv'] = [
    $installer,
    'install',
    '--no-interaction',
    '--site-name=' . $request['siteName'],
    '--admin-user=' . $request['adminName'],
    '--admin-username=' . $request['adminUsername'],
    '--admin-password=' . $request['adminPassword'],
    '--admin-email=' . $request['adminEmail'],
    '--db-type=' . $request['dbDriver'],
    '--db-host=' . $endpoint,
    '--db-user=' . $request['dbUsername'],
    '--db-pass=' . $request['dbPassword'],
    '--db-name=' . $request['dbName'],
    '--public-folder=',
];
$_SERVER['argc'] = $argc = count($argv);

require $installer;
