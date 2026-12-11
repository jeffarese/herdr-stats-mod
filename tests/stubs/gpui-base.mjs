import { make } from "./gpui-kit.mjs";
export const h_flex = () => make("h_flex");
export const v_flex = () => make("v_flex");

// Sliders: the state records what the mod set and lets a test drag it.
export const SliderState = {
  new(opts = {}) {
    let value = opts.value ?? opts.min ?? 0;
    const handlers = {};
    return {
      opts,
      value: () => value,
      set_value(v) {
        value = v;
      },
      min_value: () => opts.min ?? 0,
      max_value: () => opts.max ?? 100,
      step_value: () => opts.step ?? 1,
      on(event, fn) {
        handlers[event] = fn;
        return true;
      },
      release: () => true,
      drag(v, cx) {
        value = v;
        handlers.change?.(v, cx);
        handlers.release?.(v, cx);
      },
    };
  },
};
export const Slider = { new: (state) => make("slider", state) };
export const SliderTrack = { new: (state) => make("slider_track", state) };
export const SliderIndicator = { new: (state) => make("slider_indicator", state) };
export const SliderThumb = { new: (state) => make("slider_thumb", state) };
