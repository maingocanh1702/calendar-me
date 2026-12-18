// Pure unit tests for mobile Step 2 auto-grow topic height clamping, placeholder scoping,
// desktop resize preservation, and optional Website/Social progressive disclosure state.
import { describe, expect, it } from 'vitest';
import {
  TOPIC_MOBILE_PLACEHOLDER,
  clampTextareaHeight,
  shouldClearTopicInlineStyle,
  shouldExpandLinkField,
  topicPlaceholder,
} from '../src/client/booking-form-rules';

describe('clampTextareaHeight', () => {
  it('clamps scrollHeight below minPx up to minPx without scrolling', () => {
    expect(clampTextareaHeight(40, 68, 152)).toEqual({ height: 68, scrollable: false });
  });

  it('keeps scrollHeight inside [minPx, maxPx] without scrolling', () => {
    expect(clampTextareaHeight(110, 68, 152)).toEqual({ height: 110, scrollable: false });
  });

  it('caps scrollHeight above maxPx and enables scrolling', () => {
    expect(clampTextareaHeight(240, 68, 152)).toEqual({ height: 152, scrollable: true });
  });

  it('does not enable scrolling when scrollHeight equals maxPx exactly', () => {
    expect(clampTextareaHeight(152, 68, 152)).toEqual({ height: 152, scrollable: false });
  });

  it('handles min boundary, non-finite inputs, and inverted bounds safely', () => {
    expect(clampTextareaHeight(68, 68, 152)).toEqual({ height: 68, scrollable: false });
    expect(clampTextareaHeight(0, 68, 152)).toEqual({ height: 68, scrollable: false });
    expect(clampTextareaHeight(Number.NaN, 68, 152)).toEqual({ height: 68, scrollable: false });
    expect(clampTextareaHeight(200, 100, 80)).toEqual({ height: 100, scrollable: true });
  });
});

describe('shouldExpandLinkField', () => {
  it('stays collapsed when empty, no error, and not opened by user', () => {
    expect(shouldExpandLinkField('', '', false)).toBe(false);
  });

  it('stays collapsed when value contains only whitespace', () => {
    expect(shouldExpandLinkField('   ', '', false)).toBe(false);
    expect(shouldExpandLinkField('\t\n ', '   ', false)).toBe(false);
    expect(shouldExpandLinkField('\u200B', '', false)).toBe(false);
  });

  it('expands when prefilled or autofilled with a link value', () => {
    expect(shouldExpandLinkField('https://a.dev', '', false)).toBe(true);
    expect(shouldExpandLinkField('  https://a.dev  ', '', false)).toBe(true);
  });

  it('expands when a validation error is active on the link field', () => {
    expect(shouldExpandLinkField('', 'Enter a valid URL', false)).toBe(true);
  });

  it('expands when the guest explicitly opened the field', () => {
    expect(shouldExpandLinkField('', '', true)).toBe(true);
  });
});

describe('topicPlaceholder mobile-only guard', () => {
  it('returns the mobile placeholder on phones and empty string on desktop', () => {
    expect(topicPlaceholder(true)).toBe(TOPIC_MOBILE_PLACEHOLDER);
    expect(topicPlaceholder(false)).toBe('');
  });
});

describe('shouldClearTopicInlineStyle desktop resize preservation', () => {
  it('clears inline height only when transitioning from mobile auto-grow back to desktop', () => {
    expect(shouldClearTopicInlineStyle(false, false)).toBe(false);
    expect(shouldClearTopicInlineStyle(true, false)).toBe(false);
    expect(shouldClearTopicInlineStyle(true, true)).toBe(false);
    expect(shouldClearTopicInlineStyle(false, true)).toBe(true);
  });
});
