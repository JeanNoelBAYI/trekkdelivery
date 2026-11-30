import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { buildTheme, toTailwindTheme } from '@trekk/tokens';
import axe from 'axe-core';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Alert, Badge, Button, Card, EmptyState, Skeleton, Spinner, StatusBadge, TextField, ThemeStyle } from '../src';

afterEach(cleanup);

/** axe in jsdom: structure, names, ARIA. Colour contrast is proven in @trekk/tokens instead (jsdom has no layout). */
async function a11y(container: HTMLElement) {
  const r = await axe.run(container, { rules: { 'color-contrast': { enabled: false }, region: { enabled: false } } });
  return r.violations.map((v) => `${v.id}: ${v.help}`);
}

describe('accessibility (axe)', () => {
  it('a complete sign-in style form has no violations', async () => {
    const { container } = render(
      <main>
        <Card title="Sign in">
          <form>
            <TextField label="Phone number" hint="We will text you a code" required inputMode="tel" autoComplete="tel" />
            <TextField label="Code" error="That code is wrong or has expired" inputMode="numeric" autoComplete="one-time-code" />
            <Alert tone="danger" title="Could not sign in">Check the code and try again.</Alert>
            <Button type="submit" loading>Continue</Button>
            <Button variant="secondary">Back</Button>
          </form>
        </Card>
        <StatusBadge kind="order" status="READY_FOR_PICKUP" />
        <Badge tone="success">Open</Badge>
        <Spinner />
        <Skeleton className="h-4 w-20" />
        <EmptyState title="No orders yet" description="Your orders will show up here." action={<Button>Browse stores</Button>} />
      </main>,
    );
    expect(await a11y(container)).toEqual([]);
  });
});

describe('TextField', () => {
  it('links label, hint and error for screen readers', () => {
    render(<TextField label="Phone number" hint="Nigerian mobile" error="Enter a valid number" />);
    const input = screen.getByLabelText('Phone number');
    expect(input).toHaveProperty('ariaInvalid', 'true');
    const described = input.getAttribute('aria-describedby')!.split(' ').map((id) => document.getElementById(id)?.textContent);
    expect(described).toEqual(['Nigerian mobile', 'Enter a valid number']);
  });
  it('is not marked invalid without an error', () => {
    render(<TextField label="Name" />);
    expect(screen.getByLabelText('Name').hasAttribute('aria-invalid')).toBe(false);
  });
});

describe('Button', () => {
  it('while loading: disabled, announced busy, and clicks are ignored', async () => {
    const onClick = vi.fn();
    render(<Button loading onClick={onClick}>Pay ₦12,300</Button>);
    const btn = screen.getByRole('button', { name: 'Pay ₦12,300' });
    expect(btn.getAttribute('aria-busy')).toBe('true');
    await userEvent.click(btn);
    expect(onClick).not.toHaveBeenCalled();
  });
  it('defaults to type=button so it never submits a form by accident', () => {
    render(<Button>Cancel</Button>);
    expect(screen.getByRole('button').getAttribute('type')).toBe('button');
  });
});

describe('Alert and StatusBadge', () => {
  it('danger and warning interrupt; info is polite', () => {
    render(<><Alert tone="danger">Payment failed</Alert><Alert tone="info">Saved</Alert></>);
    expect(screen.getByRole('alert').textContent).toBe('Payment failed');
    expect(screen.getByRole('status').textContent).toBe('Saved');
  });
  it('shows the shared wording for each status', () => {
    render(<><StatusBadge kind="delivery" status="COURIER_ASSIGNMENT_PENDING" /><StatusBadge kind="tracking" status="on_the_way" /></>);
    expect(screen.getByText('Finding courier')).toBeTruthy();
    expect(screen.getByText('On the way')).toBeTruthy();
  });
});

describe('theme', () => {
  it('ThemeStyle inlines only generated token CSS for the tenant brand', () => {
    const { container } = render(<ThemeStyle brand={{ primary: '#F68B1E' }} />);
    const css = container.querySelector('style#trekk-theme')!.innerHTML;
    expect(css).toContain('--color-primary:');
    expect(css).not.toContain('<');
  });
  it('theme.css matches the tokens (regenerate with UPDATE_THEME=1)', () => {
    const file = join(__dirname, '..', 'theme.css');
    const generated = toTailwindTheme(buildTheme());
    if (process.env.UPDATE_THEME === '1') writeFileSync(file, generated);
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file, 'utf8').replace(/\r\n/g, '\n')).toBe(generated);
  });
});
