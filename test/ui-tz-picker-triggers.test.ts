// Pure tests for mobile timezone chip labels, multi-trigger outside-click containment,
// mobile sticky bar clearance, reschedule bar transitions, and DST-spanning slot formatting.
import { describe, expect, it } from 'vitest';
import {
  barJumpLabel,
  selectRevealTarget,
  shouldPreventFocusScroll,
  slotRevealScrollDelta,
} from '../src/client/book-time-step';
import {
  CONFIRM_IO_THRESHOLD,
  isConfirmIntersecting,
  rescheduleBarState,
  rescheduleSlotDisplay,
} from '../src/client/reschedule-page';
import { gmtLabel, pickZone } from '../src/client/slot-time-formatting';
import { chipLabelForDay, isInsidePicker, type ContainsTarget } from '../src/client/tz-picker';

const at = (utc: string) => Date.parse(utc);

function fakeNode(name: string): Node {
  return { nodeName: name } as unknown as Node;
}

function fakeContainer(members: readonly Node[]): ContainsTarget {
  return {
    contains(target: Node | null) {
      return target !== null && members.includes(target);
    },
  };
}

describe('mobile timezone chip labels via gmtLabel', () => {
  it('formats 45-minute offset zones (Asia/Kathmandu → GMT+5:45)', () => {
    expect(gmtLabel('Asia/Kathmandu', at('2026-12-18T10:00:00Z'))).toBe('GMT+5:45');
  });

  it('tracks DST offsets accurately (America/New_York: GMT-5 in January, GMT-4 in July)', () => {
    expect(gmtLabel('America/New_York', at('2027-01-15T12:00:00Z'))).toBe('GMT-5');
    expect(gmtLabel('America/New_York', at('2027-07-15T12:00:00Z'))).toBe('GMT-4');
  });

  it('canonicalizes legacy aliases before computing the chip label (Asia/Saigon → GMT+7)', () => {
    const canonical = pickZone('Asia/Saigon');
    expect(canonical).toBe('Asia/Ho_Chi_Minh');
    expect(gmtLabel(canonical, at('2026-12-18T10:00:00Z'))).toBe('GMT+7');
  });
});

describe('isInsidePicker multi-trigger containment', () => {
  const searchInput = fakeNode('INPUT');
  const desktopTrigger = fakeNode('BUTTON#tz-trigger');
  const mobileChip = fakeNode('BUTTON#tz-chip');
  const chipIcon = fakeNode('SVG');
  const outsideNode = fakeNode('DIV#outside');

  const container = fakeContainer([searchInput, desktopTrigger]);
  const triggerContainers = [fakeContainer([desktopTrigger]), fakeContainer([mobileChip, chipIcon])];

  it('returns true when target is inside the picker container', () => {
    expect(isInsidePicker(searchInput, container, triggerContainers)).toBe(true);
  });

  it('returns true when target is the mobile chip or a descendant of an extra trigger', () => {
    expect(isInsidePicker(mobileChip, container, triggerContainers)).toBe(true);
    expect(isInsidePicker(chipIcon, container, triggerContainers)).toBe(true);
  });

  it('returns false when target is outside both the container and all triggers', () => {
    expect(isInsidePicker(outsideNode, container, triggerContainers)).toBe(false);
    expect(isInsidePicker(outsideNode, container, [])).toBe(false);
  });

  it('returns false when target is null', () => {
    expect(isInsidePicker(null, container, triggerContainers)).toBe(false);
  });
});

describe('rescheduleBarState mobile sticky bar transitions', () => {
  it('hides the bar completely before a slot is picked or outside the ready view', () => {
    expect(rescheduleBarState({ hasPicked: false, view: 'ready', isSubmitting: false, confirmInView: false })).toEqual({
      hasSlot: false,
      tucked: false,
      buttonDisabled: true,
    });
    for (const view of ['loading', 'success', 'blocked', 'terminal', 'invalid', 'failed']) {
      expect(rescheduleBarState({ hasPicked: true, view, isSubmitting: false, confirmInView: false }), view).toEqual({
        hasSlot: false,
        tucked: false,
        buttonDisabled: true,
      });
    }
  });

  it('shows the bar on ready when a slot is picked and Confirm is out of view, and tucks when Confirm enters view', () => {
    expect(rescheduleBarState({ hasPicked: true, view: 'ready', isSubmitting: false, confirmInView: false })).toEqual({
      hasSlot: true,
      tucked: false,
      buttonDisabled: false,
    });
    expect(rescheduleBarState({ hasPicked: true, view: 'ready', isSubmitting: false, confirmInView: true })).toEqual({
      hasSlot: true,
      tucked: true,
      buttonDisabled: false,
    });
  });

  it('keeps hasSlot true while submitting and tucks + disables the bar to prevent layout shift on submit/error', () => {
    expect(rescheduleBarState({ hasPicked: true, view: 'ready', isSubmitting: true, confirmInView: true })).toEqual({
      hasSlot: true,
      tucked: true,
      buttonDisabled: true,
    });
    expect(rescheduleBarState({ hasPicked: true, view: 'ready', isSubmitting: true, confirmInView: false })).toEqual({
      hasSlot: true,
      tucked: true,
      buttonDisabled: true,
    });
    expect(rescheduleBarState({ hasPicked: true, view: 'ready', isSubmitting: false, confirmInView: true })).toEqual({
      hasSlot: true,
      tucked: true,
      buttonDisabled: false,
    });
  });
});

describe('chipLabelForDay across DST transitions', () => {
  it('uses the displayed day slot instant when crossing a DST boundary (New York Mar 8 -> Mar 15, 2027)', () => {
    const nowBeforeDst = at('2027-03-08T12:00:00Z');
    const march15Slot = at('2027-03-15T09:00:00Z');
    expect(chipLabelForDay('America/New_York', { dayFirstStartMs: march15Slot, nowMs: nowBeforeDst })).toEqual({
      gmt: 'GMT-4',
      ariaLabel: 'Time zone: America/New_York (GMT-4). Change time zone',
    });
    expect(
      chipLabelForDay('America/New_York', { pickedStartMs: march15Slot, dayFirstStartMs: march15Slot, nowMs: nowBeforeDst }),
    ).toEqual({
      gmt: 'GMT-4',
      ariaLabel: 'Time zone: America/New_York (GMT-4). Change time zone',
    });
  });

  it('prefers pickedStartMs over dayFirstStartMs on a DST-transition day and falls back to nowMs when no slots exist', () => {
    const nowBeforeDst = at('2027-03-08T12:00:00Z');
    const preSpringSlot = at('2027-03-14T06:00:00Z');
    const postSpringSlot = at('2027-03-14T08:00:00Z');
    expect(
      chipLabelForDay('America/New_York', {
        pickedStartMs: postSpringSlot,
        dayFirstStartMs: preSpringSlot,
        nowMs: nowBeforeDst,
      }).gmt,
    ).toBe('GMT-4');
    expect(chipLabelForDay('America/New_York', { nowMs: nowBeforeDst }).gmt).toBe('GMT-5');
    expect(chipLabelForDay('Asia/Saigon', { nowMs: nowBeforeDst })).toEqual({
      gmt: 'GMT+7',
      ariaLabel: 'Time zone: Asia/Ho_Chi_Minh (GMT+7). Change time zone',
    });
  });

  it('ignores stale picked/day slot timestamps while reloading after slot_taken across a DST boundary', () => {
    const nowBeforeDst = at('2027-03-08T12:00:00Z');
    const rejectedMarch15Slot = at('2027-03-15T09:00:00Z');
    expect(
      chipLabelForDay('America/New_York', {
        isLoading: true,
        pickedStartMs: rejectedMarch15Slot,
        dayFirstStartMs: rejectedMarch15Slot,
        nowMs: nowBeforeDst,
      }),
    ).toEqual({
      gmt: 'GMT-5',
      ariaLabel: 'Time zone: America/New_York (GMT-5). Change time zone',
    });
  });
});

describe('isConfirmIntersecting threshold guard', () => {
  it('requires both isIntersecting and intersectionRatio >= 0.5', () => {
    expect(CONFIRM_IO_THRESHOLD).toBe(0.5);
    expect(isConfirmIntersecting({ isIntersecting: false, intersectionRatio: 0 })).toBe(false);
    expect(isConfirmIntersecting({ isIntersecting: true, intersectionRatio: 1 / 48 })).toBe(false);
    expect(isConfirmIntersecting({ isIntersecting: true, intersectionRatio: 0.49 })).toBe(false);
    expect(isConfirmIntersecting({ isIntersecting: false, intersectionRatio: 0.5 })).toBe(false);
    expect(isConfirmIntersecting({ isIntersecting: true, intersectionRatio: 0.5 })).toBe(true);
    expect(isConfirmIntersecting({ isIntersecting: true, intersectionRatio: 0.75 })).toBe(true);
    expect(isConfirmIntersecting({ isIntersecting: true, intersectionRatio: 1 })).toBe(true);
  });
});

describe('slotRevealScrollDelta mobile sticky bar clearance', () => {
  it('returns 0 on desktop (no sticky bar) and when a first-row slot already clears the bar', () => {
    expect(slotRevealScrollDelta({ slotTop: 580, slotBottom: 633, barTop: null, barHeight: 0, viewportHeight: 900 })).toBe(0);
    expect(slotRevealScrollDelta({ slotTop: 580, slotBottom: 633, barTop: 595, barHeight: 0, viewportHeight: 664 })).toBe(0);
    expect(slotRevealScrollDelta({ slotTop: 529, slotBottom: 577, barTop: 595, barHeight: 69, viewportHeight: 664 })).toBe(0);
  });

  it('computes the exact minimal scroll on both frame 0 of slideUpBar (translateY(100%)) and settled geometry', () => {
    expect(slotRevealScrollDelta({ slotTop: 585, slotBottom: 633, barTop: 664, barHeight: 69, viewportHeight: 664 })).toBe(46);
    expect(slotRevealScrollDelta({ slotTop: 585, slotBottom: 633, barTop: 595, barHeight: 69, viewportHeight: 664 })).toBe(46);
  });

  it('clamps scroll delta so the top of the selected slot is never scrolled past y=0', () => {
    expect(slotRevealScrollDelta({ slotTop: 20, slotBottom: 620, barTop: 595, barHeight: 69, viewportHeight: 664 })).toBe(20);
  });

  it('selects the right reveal target and keeps focused controls above the sticky bar on short viewports', () => {
    expect(
      selectRevealTarget({ isLoading: false, hasPicked: true, trigger: 'pick', hasUserFocus: true, sheetOpen: false }),
    ).toBe('slot');
    expect(
      selectRevealTarget({ isLoading: false, hasPicked: true, trigger: 'deeplink', hasUserFocus: false, sheetOpen: false }),
    ).toBe('slot');
    expect(
      selectRevealTarget({ isLoading: false, hasPicked: true, trigger: 'deeplink', hasUserFocus: true, sheetOpen: false }),
    ).toBe('focused');
    expect(slotRevealScrollDelta({ slotTop: 14, slotBottom: 58, barTop: 664, barHeight: 69, viewportHeight: 664 })).toBe(0);
    expect(slotRevealScrollDelta({ slotTop: 497, slotBottom: 541, barTop: 553, barHeight: 69, viewportHeight: 553 })).toBe(65);
    expect(
      selectRevealTarget({ isLoading: false, hasPicked: true, trigger: 'none', hasUserFocus: false, sheetOpen: false }),
    ).toBe('none');
    expect(
      selectRevealTarget({ isLoading: false, hasPicked: true, trigger: 'pick', hasUserFocus: true, sheetOpen: true }),
    ).toBe('none');
    expect(
      selectRevealTarget({ isLoading: true, hasPicked: true, trigger: 'deeplink', hasUserFocus: false, sheetOpen: false }),
    ).toBe('none');
    expect(
      selectRevealTarget({ isLoading: false, hasPicked: false, trigger: 'pick', hasUserFocus: false, sheetOpen: false }),
    ).toBe('none');
  });

  it('prevents native focus scroll only on mobile when an untucked sticky bar is visible', () => {
    expect(shouldPreventFocusScroll('pick', 69, false)).toBe(true);
    expect(shouldPreventFocusScroll('pick', 0, false)).toBe(false);
    expect(shouldPreventFocusScroll('pick', 69, true)).toBe(false);
    expect(shouldPreventFocusScroll('none', 69, false)).toBe(false);
    expect(shouldPreventFocusScroll('deeplink', 69, false)).toBe(false);
  });
});

describe('rescheduleSlotDisplay across DST-spanning calls', () => {
  it('keeps standard formatting when start and end share the same GMT offset', () => {
    expect(rescheduleSlotDisplay(at('2026-12-22T03:00:00Z'), at('2026-12-22T04:00:00Z'), 'Asia/Ho_Chi_Minh', '12h')).toEqual({
      when: 'Tue, Dec 22 · 10:00–11:00 AM',
      zoneLine: 'Asia/Ho_Chi_Minh (GMT+7)',
    });
  });

  it('shows both endpoint offsets when a 60-min call spans US fall-back (Nov 7, 2027 05:00–06:00 UTC)', () => {
    const startMs = at('2027-11-07T05:00:00Z');
    const endMs = at('2027-11-07T06:00:00Z');
    expect(rescheduleSlotDisplay(startMs, endMs, 'America/New_York', '12h')).toEqual({
      when: 'Sun, Nov 7 · 1:00 AM GMT-4–1:00 AM GMT-5',
      zoneLine: 'America/New_York (GMT-4 → GMT-5)',
    });
    expect(rescheduleSlotDisplay(startMs, endMs, 'America/New_York', '24h')).toEqual({
      when: 'Sun, Nov 7 · 01:00 GMT-4–01:00 GMT-5',
      zoneLine: 'America/New_York (GMT-4 → GMT-5)',
    });
  });

  it('shows both endpoint offsets when a 60-min call spans US spring-forward (Mar 14, 2027 06:30–07:30 UTC)', () => {
    const startMs = at('2027-03-14T06:30:00Z');
    const endMs = at('2027-03-14T07:30:00Z');
    expect(rescheduleSlotDisplay(startMs, endMs, 'America/New_York', '12h')).toEqual({
      when: 'Sun, Mar 14 · 1:30 AM GMT-5–3:30 AM GMT-4',
      zoneLine: 'America/New_York (GMT-5 → GMT-4)',
    });
    expect(rescheduleSlotDisplay(startMs, endMs, 'America/New_York', '24h')).toEqual({
      when: 'Sun, Mar 14 · 01:30 GMT-5–03:30 GMT-4',
      zoneLine: 'America/New_York (GMT-5 → GMT-4)',
    });
  });
});

describe('barJumpLabel accessible bottom-bar jump text', () => {
  it('formats long date and clock in 12h and 24h for canonicalized zones', () => {
    const ms = at('2026-12-19T07:30:00Z');
    expect(barJumpLabel(ms, 'Asia/Saigon', '12h')).toBe('Show Saturday, December 19, 2:30 PM');
    expect(barJumpLabel(ms, 'Asia/Ho_Chi_Minh', '24h')).toBe('Show Saturday, December 19, 14:30');
    expect(barJumpLabel(ms, 'America/New_York', '12h')).toBe('Show Saturday, December 19, 2:30 AM');
  });
});
