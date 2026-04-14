import {themes as prismThemes} from 'prism-react-renderer';
import type {Config} from '@docusaurus/types';
import type * as Preset from '@docusaurus/preset-classic';

const config: Config = {
  title: 'Penguin SDK',
  tagline: 'Monetize AI agents with contextual, intent-matched advertising',
  favicon: 'img/favicon.ico',

  future: {
    v4: true,
  },

  url: 'https://rtrivedi.github.io',
  baseUrl: '/penguin-sdk/',

  organizationName: 'rtrivedi',
  projectName: 'penguin-sdk',
  trailingSlash: false,

  onBrokenLinks: 'throw',

  i18n: {
    defaultLocale: 'en',
    locales: ['en'],
  },

  presets: [
    [
      'classic',
      {
        docs: {
          sidebarPath: './sidebars.ts',
          editUrl: 'https://github.com/rtrivedi/penguin-sdk/tree/main/docs-site/',
        },
        blog: false,
        theme: {
          customCss: './src/css/custom.css',
        },
      } satisfies Preset.Options,
    ],
  ],

  themeConfig: {
    colorMode: {
      respectPrefersColorScheme: true,
    },
    navbar: {
      title: 'Penguin SDK',
      items: [
        {
          type: 'docSidebar',
          sidebarId: 'docsSidebar',
          position: 'left',
          label: 'Docs',
        },
        {
          href: 'https://www.npmjs.com/package/penguin-sdk',
          label: 'npm',
          position: 'right',
        },
        {
          href: 'https://github.com/rtrivedi/penguin-sdk',
          label: 'GitHub',
          position: 'right',
        },
      ],
    },
    footer: {
      style: 'dark',
      links: [
        {
          title: 'Docs',
          items: [
            { label: 'Quick Start', to: '/docs/quickstart' },
            { label: 'API Reference', to: '/docs/api-reference' },
          ],
        },
        {
          title: 'Resources',
          items: [
            { label: 'npm Package', href: 'https://www.npmjs.com/package/penguin-sdk' },
            { label: 'GitHub', href: 'https://github.com/rtrivedi/penguin-sdk' },
          ],
        },
      ],
      copyright: `Copyright © ${new Date().getFullYear()} Penguin SDK. Built with Docusaurus.`,
    },
    prism: {
      theme: prismThemes.github,
      darkTheme: prismThemes.dracula,
      additionalLanguages: ['bash', 'json'],
    },
  } satisfies Preset.ThemeConfig,
};

export default config;
