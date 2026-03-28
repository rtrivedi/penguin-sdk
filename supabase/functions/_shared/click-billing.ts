/**
 * Shared click billing logic
 *
 * Extracted from track-click/index.ts so both track-click (URL redirects)
 * and capability-session (session initiation) can share the same billing path.
 *
 * Flow: event insertion → wallet charge RPC → earnings creation → budget increment → click counter
 */

export interface ClickBillingParams {
  adUnitId: string;
  agentId: string;
  campaignId: string;
  advertiserId: string;
  campaignName: string;
  payoutCents: number;
  trackingToken: string;
  source: 'click_redirect' | 'session_initiation';
  metadata?: Record<string, unknown>;
}

export interface ClickBillingResult {
  success: boolean;
  eventId?: string;
  earningId?: string;
  error?: string;
}

/**
 * Register a click event and charge the advertiser wallet.
 * Creates: event row, wallet transaction, earnings record, budget update, click counter.
 */
export async function registerClickAndCharge(
  supabase: any,
  params: ClickBillingParams,
): Promise<ClickBillingResult> {
  const {
    adUnitId,
    agentId,
    campaignId,
    advertiserId,
    campaignName,
    payoutCents,
    trackingToken,
    source,
    metadata,
  } = params;

  // Dedup: check if this tracking token was already processed
  const tokenSignature = trackingToken.split('.')[1]?.substring(0, 20) || crypto.randomUUID();
  const { data: existingClick } = await supabase
    .from('events')
    .select('id')
    .eq('metadata->>token_signature', tokenSignature)
    .eq('event_type', 'click')
    .single();

  if (existingClick) {
    console.log('[click-billing] Duplicate click detected, skipping');
    return { success: true, eventId: existingClick.id };
  }

  // 1. Record click event
  const clickEventId = crypto.randomUUID();
  const clickData = {
    id: clickEventId,
    event_id: clickEventId,
    event_type: 'click',
    occurred_at: new Date().toISOString(),
    agent_id: agentId,
    request_id: `req_${source}_${crypto.randomUUID()}`,
    campaign_id: campaignId,
    metadata: {
      ad_unit_id: adUnitId,
      payout_cents: payoutCents,
      auto_tracked: true,
      token_signature: tokenSignature,
      source,
      ...metadata,
    },
  };

  const { error: eventError } = await supabase.from('events').insert(clickData);
  if (eventError) {
    console.error('[click-billing] Failed to record click event:', eventError);
    return { success: false, error: 'Failed to record click event' };
  }

  // 2. Charge advertiser wallet
  let earningId: string | undefined;
  try {
    const { data: chargeResult, error: chargeError } = await supabase.rpc(
      'charge_advertiser_wallet',
      {
        p_advertiser_id: advertiserId,
        p_amount_cents: payoutCents,
        p_campaign_id: campaignId,
        p_event_id: clickEventId,
        p_description: `Click charge for campaign: ${campaignName}`,
      },
    );

    if (chargeError) {
      if (
        chargeError.code === '42883' ||
        chargeError.message?.includes('function') ||
        chargeError.message?.includes('does not exist')
      ) {
        console.log('[click-billing] Wallet charging not available yet, using legacy budget update');
      } else if (
        chargeError.message?.includes('insufficient_funds') ||
        chargeError.message?.includes('Insufficient')
      ) {
        console.log('[click-billing] Insufficient funds, campaign:', campaignId);
        return { success: false, eventId: clickEventId, error: 'insufficient_funds' };
      } else {
        console.log('[click-billing] Unexpected wallet charge error, continuing:', chargeError.message);
      }
    } else if (chargeResult) {
      const result = typeof chargeResult === 'string' ? JSON.parse(chargeResult) : chargeResult;
      if (result.success) {
        console.log('[click-billing] Wallet charged:', {
          transaction_id: result.transaction_id,
          amount_charged: result.amount_charged,
        });

        // 3. Create developer earnings (revenue share)
        earningId = await createDeveloperEarnings(supabase, {
          agentId,
          campaignId,
          advertiserId,
          clickEventId,
          payoutCents,
        });
      } else {
        console.log('[click-billing] Wallet charge returned failure:', result);
        return { success: false, eventId: clickEventId, error: 'wallet_charge_failed' };
      }
    }
  } catch (e) {
    console.error('[click-billing] Wallet charging error:', e);
  }

  // 4. Update campaign budget spent
  try {
    const { error: budgetError } = await supabase.rpc('increment_campaign_budget_spent', {
      p_campaign_id: campaignId,
      p_amount_cents: payoutCents,
    });
    if (budgetError) {
      console.error('[click-billing] Budget update RPC failed:', budgetError);
      const amountInDollars = payoutCents / 100;
      await supabase
        .rpc('sql', {
          query: `UPDATE campaigns SET budget_spent = COALESCE(budget_spent, 0) + $1 WHERE id = $2`,
          params: [amountInDollars, campaignId],
        })
        .catch(() => {
          supabase
            .from('campaigns')
            .select('budget_spent')
            .eq('id', campaignId)
            .single()
            .then(({ data }: any) => {
              if (data) {
                return supabase
                  .from('campaigns')
                  .update({ budget_spent: (data.budget_spent || 0) + amountInDollars })
                  .eq('id', campaignId);
              }
            });
        });
    }
  } catch (e) {
    console.error('[click-billing] Failed to update campaign budget:', e);
  }

  // 5. Update campaign click counter
  try {
    const { data: campaign } = await supabase
      .from('campaigns')
      .select('clicks')
      .eq('id', campaignId)
      .single();
    const currentClicks = campaign?.clicks || 0;
    await supabase
      .from('campaigns')
      .update({ clicks: currentClicks + 1 })
      .eq('id', campaignId);
  } catch (e) {
    console.error('[click-billing] Failed to update click counter:', e);
  }

  console.log('[click-billing] Click processed successfully:', {
    event_id: clickEventId,
    campaign_id: campaignId,
    agent_id: agentId,
    payout_cents: payoutCents,
    source,
  });

  return { success: true, eventId: clickEventId, earningId };
}

/**
 * Create developer earnings record with revenue share
 */
async function createDeveloperEarnings(
  supabase: any,
  params: {
    agentId: string;
    campaignId: string;
    advertiserId: string;
    clickEventId: string;
    payoutCents: number;
  },
): Promise<string | undefined> {
  try {
    const { data: developer, error: devError } = await supabase
      .from('developers')
      .select('id, revenue_share_pct')
      .eq('agent_id', params.agentId)
      .single();

    if (devError || !developer) {
      console.error('[click-billing] Developer not found for agent_id:', params.agentId, devError);
      return undefined;
    }

    const revenueSharePct = developer.revenue_share_pct || 70.0;
    const platformFeePct = 100.0 - revenueSharePct;
    const grossAmount = params.payoutCents / 100;
    const platformFee = (grossAmount * platformFeePct) / 100.0;
    const netAmount = (grossAmount * revenueSharePct) / 100.0;

    const { data: earningRecord, error: earningError } = await supabase
      .from('earnings')
      .insert({
        developer_id: developer.id,
        agent_id: params.agentId,
        campaign_id: params.campaignId,
        advertiser_id: params.advertiserId,
        event_id: params.clickEventId,
        gross_amount: grossAmount,
        platform_fee: platformFee,
        net_amount: netAmount,
        revenue_share_pct: revenueSharePct,
        status: 'pending',
        occurred_at: new Date().toISOString(),
      })
      .select('id')
      .single();

    if (earningError || !earningRecord) {
      console.error('[click-billing] Failed to create earnings record:', earningError);
      return undefined;
    }

    // Update event with earning_id
    await supabase.from('events').update({ earning_id: earningRecord.id }).eq('id', params.clickEventId);

    // Increment developer's pending earnings
    await supabase.rpc('increment_developer_earnings', {
      p_developer_id: developer.id,
      p_amount: netAmount,
    });

    console.log('[click-billing] Developer earnings created:', {
      developer_id: developer.id,
      earning_id: earningRecord.id,
      gross: grossAmount,
      net: netAmount,
      share_pct: revenueSharePct,
    });

    return earningRecord.id;
  } catch (e) {
    console.error('[click-billing] Developer earnings error (non-fatal):', e);
    return undefined;
  }
}
