import type {ReactNode} from 'react';
import clsx from 'clsx';
import Link from '@docusaurus/Link';
import useDocusaurusContext from '@docusaurus/useDocusaurusContext';
import Layout from '@theme/Layout';
import Heading from '@theme/Heading';

import styles from './index.module.css';

function HomepageHeader() {
  const {siteConfig} = useDocusaurusContext();
  return (
    <header className={clsx('hero hero--primary', styles.heroBanner)}>
      <div className="container">
        <Heading as="h1" className="hero__title">
          {siteConfig.title}
        </Heading>
        <p className="hero__subtitle">{siteConfig.tagline}</p>
        <div className={styles.buttons}>
          <Link
            className="button button--secondary button--lg"
            to="/docs/quickstart">
            Quick Start (5 min)
          </Link>
        </div>
      </div>
    </header>
  );
}

function Feature({title, description}: {title: string; description: string}) {
  return (
    <div className={clsx('col col--4')}>
      <div className="text--center padding-horiz--md padding-vert--lg">
        <Heading as="h3">{title}</Heading>
        <p>{description}</p>
      </div>
    </div>
  );
}

export default function Home(): ReactNode {
  const {siteConfig} = useDocusaurusContext();
  return (
    <Layout
      title="Monetize AI Agents"
      description="TypeScript SDK for monetizing AI agents with contextual, intent-matched advertising">
      <HomepageHeader />
      <main>
        <section className="container padding-vert--xl">
          <div className="row">
            <Feature
              title="One API Call"
              description="Pass the user's message to decideFromContext() and get relevant sponsored content. Impressions tracked automatically."
            />
            <Feature
              title="70% Revenue Share"
              description="Earn 70% of every click and session start. Typical values: $0.15-$0.35 per click. Plus prediction bonuses."
            />
            <Feature
              title="Interactive Sessions"
              description="Let users get quotes, book appointments, and compare plans through multi-turn conversations with business agents."
            />
          </div>
        </section>
        <section className="container padding-vert--lg">
          <div className="text--center">
            <Heading as="h2">Get started in 5 minutes</Heading>
            <pre style={{display: 'inline-block', textAlign: 'left', padding: '1.5rem', borderRadius: '8px', fontSize: '0.9rem'}}>
{`npm install penguin-sdk

import { PenguinClient } from 'penguin-sdk';

const client = new PenguinClient({ apiKey: 'am_test_...' });

const response = await client.decideFromContext({
  context: 'I need help filing my taxes',
});`}
            </pre>
          </div>
        </section>
      </main>
    </Layout>
  );
}
