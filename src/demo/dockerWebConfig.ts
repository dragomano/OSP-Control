export const WEB_IMAGES = { Apache: 'httpd:2.4', Nginx: 'nginx:stable', Caddy: 'caddy:2' } as const;
export type WebEngine = keyof typeof WEB_IMAGES;

export function demoWebConfig(
  engine: WebEngine,
  domain: string,
  aliases: string[],
  root: string,
  php: boolean,
  backend: number | undefined,
) {
  const names = [domain, ...aliases].join(' ');
  const path = JSON.stringify(root);
  if (engine === 'Apache') {
    const lines = [
      ...(php || backend ? ['LoadModule proxy_module modules/mod_proxy.so'] : []),
      ...(php
        ? [
            'LoadModule proxy_fcgi_module modules/mod_proxy_fcgi.so',
            'LoadModule rewrite_module modules/mod_rewrite.so',
          ]
        : []),
      ...(backend ? ['LoadModule proxy_http_module modules/mod_proxy_http.so'] : []),
      '<VirtualHost *:80>',
      `    ServerName ${domain}`,
      ...(aliases.length ? [`    ServerAlias ${aliases.join(' ')}`] : []),
    ];
    if (backend) {
      lines.push(
        '    ProxyPreserveHost On',
        `    ProxyPass / http://app:${backend}/ upgrade=websocket`,
        `    ProxyPassReverse / http://app:${backend}/`,
      );
    } else {
      lines.push(
        `    DocumentRoot ${path}`,
        `    <Directory ${path}>`,
        '        Require all granted',
        '        Options -Indexes',
        ...(php ? ['        DirectoryIndex index.php index.html', '        AllowOverride All'] : []),
        '    </Directory>',
        '    <LocationMatch "/\\.">',
        '        Require all denied',
        '    </LocationMatch>',
      );
      if (php) {
        lines.push(
          '    <FilesMatch "\\.php$">',
          '        SetHandler "proxy:fcgi://php:9000"',
          '    </FilesMatch>',
        );
      }
    }
    return {
      filename: 'apache.conf',
      target: '/usr/local/apache2/conf/extra/osp-project.conf',
      command: ['httpd-foreground', '-c', 'Include conf/extra/osp-project.conf'],
      content: [...lines, '</VirtualHost>', ''].join('\n'),
    };
  }
  if (engine === 'Caddy') {
    const addresses = [domain, ...aliases].map((name) => `http://${name}`).join(', ');
    return {
      filename: 'Caddyfile',
      target: '/etc/caddy/Caddyfile',
      content: [
        `${addresses}, http:// {`,
        ...(backend
          ? [`    reverse_proxy app:${backend}`]
          : [
              `    root * ${path}`,
              '    @hidden path /.git* /.osp* /.env*',
              '    respond @hidden 404',
              ...(php ? ['    php_fastcgi php:9000'] : []),
              '    file_server',
            ]),
        '}',
        '',
      ].join('\n'),
    };
  }
  return {
    filename: 'nginx.conf',
    target: '/etc/nginx/conf.d/default.conf',
    content: [
      ...(backend ? ["map $http_upgrade $osp_connection_upgrade { default upgrade; '' close; }", ''] : []),
      'server {',
      '    listen 80 default_server;',
      `    server_name ${names};`,
      ...(backend
        ? [
            '    location / {',
            `        proxy_pass http://app:${backend};`,
            '        proxy_http_version 1.1;',
            '        proxy_set_header Host $http_host;',
            '        proxy_set_header X-Forwarded-Proto $scheme;',
            '        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;',
            '        proxy_set_header Upgrade $http_upgrade;',
            '        proxy_set_header Connection $osp_connection_upgrade;',
            '    }',
          ]
        : [
            `    root ${path};`,
            `    index ${php ? 'index.php ' : ''}index.html;`,
            '    location ~ /\\. { return 404; }',
            '    location / {',
            `        try_files $uri $uri/ ${php ? '/index.php?$query_string' : '=404'};`,
            '    }',
            ...(php
              ? [
                  '    location ~ \\.php$ {',
                  '        try_files $uri =404;',
                  '        include fastcgi_params;',
                  '        fastcgi_param SCRIPT_FILENAME $document_root$fastcgi_script_name;',
                  '        fastcgi_pass php:9000;',
                  '    }',
                ]
              : []),
          ]),
      '}',
      '',
    ].join('\n'),
  };
}
