import type {SidebarsConfig} from '@docusaurus/plugin-content-docs';

const sidebars: SidebarsConfig = {
  docsSidebar: [
    {
      type: 'category',
      label: 'Get Started',
      collapsed: false,
      items: ['intro', 'quickstart', 'how-it-works'],
    },
    {
      type: 'category',
      label: 'Integration Guides',
      items: ['api-reference', 'sessions', 'mobile-integration', 'context-relevance'],
    },
    {
      type: 'category',
      label: 'Monetization',
      items: ['pricing-earnings', 'developer-predictions', 'quality-scoring'],
    },
    {
      type: 'category',
      label: 'For Advertisers',
      items: ['for-advertisers'],
    },
    {
      type: 'category',
      label: 'Policies',
      items: ['trust-safety'],
    },
  ],
};

export default sidebars;
