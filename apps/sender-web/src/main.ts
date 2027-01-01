import { isCode, NAME_MAX_LENGTH } from '@airsong/protocol';
import { TransportStateEnum, ViewerStateEnum } from '@airsong/sender-core';

import { userMessageFor } from './errors.js';
import { canHostLocal } from './host.js';
import { renderQrSvg } from './qr.js';
import { createSharingController, SharePhaseEnum, type ShareStateType, type SharingControllerType } from './sharing.js';
import { isSharingSupported, sharingSupportNote } from './support.js';
import './styles.css';
import { button, create, mount } from './ui/dom.js';

/** UI-only state kept across re-renders (the controller owns the sharing state). */
type UiStateType = {
  deviceName: string;
};

/** Everything a render needs: the mount point, the controller, and UI-only state. */
type RenderContextType = {
  root: HTMLElement;
  controller: SharingControllerType;
  ui: UiStateType;
};

function transportStatusText(state: TransportStateEnum | null): string {
  switch (state) {
    case TransportStateEnum.CONNECTED:
      return 'Live';
    case TransportStateEnum.CONNECTING:
      return 'Connecting…';
    case TransportStateEnum.RECONNECTING:
      return 'Reconnecting…';
    default:
      return 'Offline';
  }
}

function viewerStateText(state: ViewerStateEnum): string {
  switch (state) {
    case ViewerStateEnum.CONNECTED:
      return 'connected';
    case ViewerStateEnum.CONNECTING:
      return 'connecting…';
    case ViewerStateEnum.DISCONNECTED:
      return 'reconnecting…';
    default:
      return '';
  }
}

function isDisabled(element: HTMLElement): boolean {
  return (element instanceof HTMLButtonElement || element instanceof HTMLInputElement) && element.disabled;
}

/** A "Stop" button that ends the session, tagged so focus can be restored to it across re-renders. */
function stopButton(controller: SharingControllerType): HTMLButtonElement {
  const element = button('Stop', 'btn btn--ghost', (): void => {
    void controller.stop();
  });
  element.dataset.focusKey = 'stop';
  return element;
}

/** A labelled "Visible to nearby devices" checkbox wired to {@link SharingControllerType.setDiscoverable}. */
function visibilityToggle(controller: SharingControllerType, checked: boolean): HTMLLabelElement {
  const input = create('input', { attrs: { type: 'checkbox' } });
  input.checked = checked;
  input.dataset.focusKey = 'visibility';
  input.addEventListener('change', (): void => {
    controller.setDiscoverable(input.checked);
  });
  const label = create('label', { className: 'toggle' });
  label.append(input, create('span', { text: 'Visible to nearby devices' }));
  return label;
}

/** Parses the app-generated QR SVG into real DOM nodes (no innerHTML), inside a `.qr` container. */
function qrContainer(url: string): HTMLDivElement {
  const container = create('div', { className: 'qr' });
  const parsed = new DOMParser().parseFromString(renderQrSvg(url), 'image/svg+xml');
  const svg = parsed.documentElement;
  // A malformed SVG parses to a <parsererror>/<html> root; only a real <svg> is adopted.
  if (svg.nodeName.toLowerCase() === 'svg') {
    container.append(document.importNode(svg, true));
  }
  return container;
}

function renderStart(controller: SharingControllerType, state: ShareStateType, ui: UiStateType): Node[] {
  const children: Node[] = [];

  if (state.phase === SharePhaseEnum.ERROR && state.errorKind !== null) {
    children.push(create('p', { className: 'error', attrs: { role: 'alert' }, text: userMessageFor(state.errorKind) }));
  }

  const nameInput = create('input', {
    className: 'field',
    attrs: { type: 'text', placeholder: 'Device name (optional)', maxlength: String(NAME_MAX_LENGTH) },
  });
  // Keep the typed name across re-renders (e.g. a failed start that returns to this screen).
  nameInput.value = ui.deviceName;
  // Its value is already in use while starting, and editing would pull focus off the heading on re-render.
  nameInput.disabled = state.phase === SharePhaseEnum.STARTING;
  nameInput.addEventListener('input', (): void => {
    ui.deviceName = nameInput.value;
  });

  children.push(nameInput, visibilityToggle(controller, state.discoverable));

  if (__AIRSONG_TEST_TONE__) {
    const testTone = create('input', { attrs: { type: 'checkbox' } });
    testTone.checked = state.useTestTone;
    testTone.addEventListener('change', (): void => {
      controller.setUseTestTone(testTone.checked);
    });
    const testToneLabel = create('label', { className: 'toggle' });
    testToneLabel.append(testTone, create('span', { text: 'Use test tone (dev)' }));
    children.push(testToneLabel);
  }

  const canStart = isSharingSupported() || __AIRSONG_TEST_TONE__;
  const starting = state.phase === SharePhaseEnum.STARTING;
  const startButton = button(starting ? 'Starting…' : 'Start sharing', 'btn btn--primary', (): void => {
    void controller.start(nameInput.value);
  });
  startButton.disabled = starting || !canStart;
  children.push(startButton);

  return children;
}

function renderSharing(controller: SharingControllerType, state: ShareStateType, code: string): Node[] {
  const children: Node[] = [];
  const url = `${window.location.origin}/r/${code}`;

  if (state.errorKind !== null) {
    children.push(create('p', { className: 'error', attrs: { role: 'alert' }, text: userMessageFor(state.errorKind) }));
  }

  children.push(create('p', { className: 'status', text: transportStatusText(state.transportState) }));
  children.push(create('p', { className: 'code-label', text: 'Session code' }));
  children.push(create('p', { className: 'code', text: code }));

  children.push(qrContainer(url));
  children.push(create('p', { className: 'url', text: url }));

  children.push(visibilityToggle(controller, state.discoverable));

  children.push(create('h2', { className: 'subtitle', text: `Listeners (${String(state.viewers.length)})` }));
  const list = create('ul', { className: 'viewers' });
  if (state.viewers.length === 0) {
    list.append(create('li', { className: 'viewers__empty', text: 'No one has joined yet.' }));
  } else {
    for (const viewer of state.viewers) {
      list.append(
        create('li', { className: 'viewers__item', text: `${viewer.name} — ${viewerStateText(viewer.state)}` }),
      );
    }
  }
  children.push(list);

  children.push(stopButton(controller));
  return children;
}

/** Shown when the server returned a code that fails validation: never echo it, but offer a way out. */
function renderInvalidCode(controller: SharingControllerType): Node[] {
  return [
    create('p', {
      className: 'error',
      attrs: { role: 'alert' },
      text: 'This session can’t be shown. Stop and start sharing again.',
    }),
    stopButton(controller),
  ];
}

function renderApp(ctx: RenderContextType, state: ShareStateType): void {
  const { root, controller, ui } = ctx;
  // Remember what had focus before the re-render, so it can be restored afterwards.
  const prevActive = document.activeElement;
  const hadFocusInApp = prevActive instanceof HTMLElement && root.contains(prevActive);
  const prevFocusKey = prevActive instanceof HTMLElement ? (prevActive.dataset.focusKey ?? null) : null;

  const children: Node[] = [
    create('h1', {
      className: 'title',
      text: 'Airsong Sender',
      attrs: { 'tabindex': '-1', 'data-focus-key': 'heading' },
    }),
  ];
  children.push(create('p', { className: 'mode', text: `Mode: ${canHostLocal() ? 'Web + Local' : 'Web'}` }));

  const note = sharingSupportNote();
  if (note !== null) {
    children.push(create('p', { className: 'note', text: note }));
  }

  if (state.phase === SharePhaseEnum.SHARING) {
    if (state.code !== null && isCode(state.code)) {
      children.push(...renderSharing(controller, state, state.code));
    } else {
      children.push(...renderInvalidCode(controller));
    }
  } else {
    children.push(...renderStart(controller, state, ui));
  }

  mount(root, ...children);

  // Restore focus to the same keyed control if it still exists and is enabled; otherwise, when focus
  // was inside the app, move it to the heading so it never silently falls back to <body>.
  let restored = false;
  if (prevFocusKey !== null) {
    const target = root.querySelector<HTMLElement>(`[data-focus-key="${prevFocusKey}"]`);
    if (target !== null && !isDisabled(target)) {
      target.focus();
      restored = true;
    }
  }
  if (!restored && hadFocusInApp) {
    root.querySelector<HTMLElement>('[data-focus-key="heading"]')?.focus();
  }
}

function main(): void {
  const root = document.getElementById('app');
  if (root === null) {
    return;
  }
  const controller = createSharingController();
  const ctx: RenderContextType = { root, controller, ui: { deviceName: '' } };
  controller.subscribe((state): void => {
    renderApp(ctx, state);
  });
}

main();
