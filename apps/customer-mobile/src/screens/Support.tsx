import type { Schemas } from '@trekk/api-client';
import { Alert, Badge, Body, Button, Card, Heading, TextField } from '@trekk/ui-native';
import { useFocusEffect } from '@react-navigation/native';
import { useCallback, useEffect, useState } from 'react';
import { View } from 'react-native';
import { describe, useLoad } from '../lib/util';
import type { ScreenProps } from '../nav';
import { client } from '../session';
import { Chip, ChipRow, Loading, Page, Row } from '../ui';

type Category = Schemas['CreateTicketInput']['category'];
const CATEGORIES: Array<[Category, string]> = [
  ['order_issue', 'Problem with an order'],
  ['missing_or_wrong_item', 'Missing or wrong item'],
  ['payment', 'Payment'],
  ['refund', 'Refund'],
  ['account', 'My account'],
  ['other', 'Something else'],
];
const CATEGORY_LABEL = Object.fromEntries(CATEGORIES) as Record<Category, string>;
const STATUS: Record<Schemas['TicketSummary']['status'], { label: string; tone: 'info' | 'warning' | 'success' | 'neutral' }> = {
  open: { label: 'Waiting for support', tone: 'info' },
  waiting_on_customer: { label: 'Waiting for you', tone: 'warning' },
  resolved: { label: 'Resolved', tone: 'success' },
  closed: { label: 'Closed', tone: 'neutral' },
};

export function SupportScreen({ navigation }: ScreenProps<'Support'>) {
  const tickets = useLoad(() => client.call(client.api.GET('/support/tickets')), []);
  useFocusEffect(useCallback(() => { void tickets.reload(); }, [])); // eslint-disable-line react-hooks/exhaustive-deps
  const list = tickets.data?.data ?? [];
  return (
    <Page refreshing={tickets.loading} onRefresh={tickets.reload} footer={<Button title="New request" onPress={() => navigation.navigate('SupportNew', {})} />}>
      <Body muted>For a problem with an order, open the order and choose “Get help with this order”: we will see exactly what you ordered.</Body>
      {tickets.error ? <Alert tone="danger" message={tickets.error} /> : null}
      {tickets.loading && !tickets.data ? <Loading /> : null}
      {tickets.data && list.length === 0 ? <Body muted>No requests yet.</Body> : null}
      {list.map((t) => (
        <Row
          key={t.id} title={t.subject} label={`${t.subject}, ${STATUS[t.status].label}`}
          subtitle={[CATEGORY_LABEL[t.category], t.order ? `Order #${t.order.number}` : null].filter(Boolean).join(' · ')}
          onPress={() => navigation.navigate('Ticket', { ticketId: t.id })}
        >
          <View style={{ marginTop: 4 }}><Badge tone={STATUS[t.status].tone} label={STATUS[t.status].label} /></View>
        </Row>
      ))}
    </Page>
  );
}

export function SupportNewScreen({ route, navigation }: ScreenProps<'SupportNew'>) {
  const { orderId, orderNumber } = route.params;
  const [category, setCategory] = useState<Category>(orderId ? 'order_issue' : 'other');
  const [subject, setSubject] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const send = async () => {
    setBusy(true); setError(null);
    try {
      const t = await client.call(client.api.POST('/support/tickets', {
        body: { category, subject: subject.trim(), message: message.trim(), ...(orderId ? { orderId } : {}) },
      }));
      navigation.replace('Ticket', { ticketId: t.id });
    } catch (e) {
      setError(describe(e, 'Could not send your request.'));
      setBusy(false);
    }
  };

  return (
    <Page footer={
      <>
        {error ? <Alert tone="danger" message={error} /> : null}
        <Button title="Send" onPress={send} loading={busy} disabled={subject.trim().length < 3 || !message.trim()} />
      </>
    }>
      {orderNumber ? <Body>About order #{orderNumber}</Body> : null}
      <Heading level={2}>What is it about?</Heading>
      <ChipRow label="Topic">
        {CATEGORIES.filter(([c]) => orderId || !['order_issue', 'missing_or_wrong_item'].includes(c)).map(([c, label]) => (
          <Chip key={c} label={label} selected={category === c} onPress={() => setCategory(c)} />
        ))}
      </ChipRow>
      <TextField label="Subject" value={subject} onChangeText={setSubject} maxLength={120} placeholder="e.g. My drink was missing" />
      <TextField label="Tell us what happened" value={message} onChangeText={setMessage} maxLength={4000} multiline style={{ minHeight: 120, textAlignVertical: 'top', paddingTop: 12 }} />
      <Body muted>Our team replies here. We may also call you on your account phone number.</Body>
    </Page>
  );
}

export function TicketScreen({ route, navigation }: ScreenProps<'Ticket'>) {
  const { ticketId } = route.params;
  const ticket = useLoad(() => client.call(client.api.GET('/support/tickets/{id}', { params: { path: { id: ticketId } } })), [ticketId]);
  const [reply, setReply] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { if (ticket.data) navigation.setOptions({ title: ticket.data.subject }); }, [navigation, ticket.data?.subject]); // eslint-disable-line react-hooks/exhaustive-deps

  if (ticket.loading && !ticket.data) return <Loading />;
  const t = ticket.data;
  if (!t) return <Page><Alert tone="danger" message={ticket.error ?? 'Could not load this request.'} /></Page>;

  const send = async () => {
    setBusy(true); setError(null);
    try {
      ticket.setData(await client.call(client.api.POST('/support/tickets/{id}/messages', { params: { path: { id: ticketId } }, body: { body: reply.trim() } })));
      setReply('');
    } catch (e) {
      setError(describe(e, 'Could not send.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Page refreshing={ticket.loading} onRefresh={ticket.reload} footer={t.status === 'closed' ? undefined : (
      <>
        {error ? <Alert tone="danger" message={error} /> : null}
        <TextField label="Reply" value={reply} onChangeText={setReply} maxLength={4000} multiline />
        <Button title="Send reply" onPress={send} loading={busy} disabled={!reply.trim()} />
      </>
    )}>
      <View style={{ gap: 6 }}>
        <Badge tone={STATUS[t.status].tone} label={STATUS[t.status].label} />
        <Body muted>{CATEGORY_LABEL[t.category]}{t.order ? ` · Order #${t.order.number}` : ''}</Body>
      </View>
      {t.messages.map((m) => (
        <Card key={m.id} title={m.from === 'you' ? 'You' : 'Support'}>
          <Body>{m.body}</Body>
          <Body muted>{new Date(m.createdAt).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</Body>
        </Card>
      ))}
      {t.status === 'closed' ? <Alert tone="info" message="This request is closed. Open a new one if you still need help." /> : null}
    </Page>
  );
}
