#!/usr/bin/env python3
"""Offline deterministic tests for media_gen routing/validation. No network,
no quota: python3 -m unittest test_media_gen -v"""
import unittest

from media_gen import (I2V, QWEN, R2V, T2V, WAN, WAN_PRO, WAN3, MediaError,
                       build_image_request, build_video_request, route_image,
                       route_video, validate_image_size)


class ImageRouting(unittest.TestCase):
    def r(self, **kw):
        return route_image(**kw)[0]

    def test_mobile_ui_mockup_defaults_to_qwen(self):
        self.assertEqual(self.r(refs=0, n=1, size="1024*1024"), QWEN)

    def test_text_heavy_dashboard_defaults_to_qwen(self):
        self.assertEqual(self.r(refs=0, n=1), QWEN)

    def test_single_reference_edit_defaults_to_qwen(self):
        self.assertEqual(self.r(refs=1), QWEN)

    def test_fast_iteration_goes_to_standard_wan(self):
        self.assertEqual(self.r(iteration=True, n=4), WAN)

    def test_iteration_without_pro_features_stays_wan_not_pro(self):
        self.assertEqual(self.r(iteration=True, n=4), WAN)

    def test_explicit_4k_escalates_to_wan_pro(self):
        self.assertEqual(self.r(wants_4k=True), WAN_PRO)

    def test_size_4k_string_escalates_to_wan_pro(self):
        self.assertEqual(self.r(size="4K"), WAN_PRO)

    def test_many_references_escalate_to_wan_pro(self):
        self.assertEqual(self.r(refs=7), WAN_PRO)

    def test_three_references_stay_qwen(self):
        self.assertEqual(self.r(refs=3), QWEN)

    def test_bbox_goes_to_wan(self):
        self.assertEqual(self.r(bbox=True, refs=1), WAN)

    def test_sequential_set_goes_to_wan_pro(self):
        self.assertEqual(self.r(sequential=True, n=4), WAN_PRO)

    def test_palette_brand_color_goes_to_wan_pro(self):
        self.assertEqual(self.r(palette=True), WAN_PRO)

    def test_explicit_user_model_wins(self):
        self.assertEqual(self.r(explicit=QWEN), QWEN)
        self.assertEqual(self.r(explicit=WAN, refs=2), WAN)
        model, reason = route_image(explicit=WAN_PRO, refs=8)
        self.assertEqual(model, WAN_PRO)
        self.assertIn("explicit", reason)

    def test_explicit_incompatible_is_explained_not_substituted(self):
        with self.assertRaises(MediaError) as e:
            route_image(explicit=QWEN, wants_4k=True)
        self.assertIn("4K", str(e.exception))
        with self.assertRaises(MediaError):
            route_image(explicit=QWEN, refs=5)
        with self.assertRaises(MediaError):
            route_image(explicit=QWEN, bbox=True)
        with self.assertRaises(MediaError):
            route_image(explicit=WAN, wants_4k=True)
        with self.assertRaises(MediaError):
            route_image(explicit=WAN_PRO, refs=10)

    def test_reason_is_explainable(self):
        _, reason = route_image(refs=7)
        self.assertIn("reference", reason.lower())


class VideoRouting(unittest.TestCase):
    def test_text_only_is_t2v(self):
        self.assertEqual(route_video()[0], T2V)

    def test_single_image_as_first_frame_is_i2v(self):
        self.assertEqual(route_video(first_frame="x.png")[0], I2V)

    def test_single_semantic_reference_is_r2v_not_i2v(self):
        # the count-based misconception must not appear in this table
        self.assertEqual(route_video(ref_count=1)[0], R2V)

    def test_many_references_are_r2v(self):
        self.assertEqual(route_video(ref_count=5)[0], R2V)

    def test_mixing_first_frame_and_references_is_rejected(self):
        with self.assertRaises(MediaError) as e:
            route_video(first_frame="a.png", ref_count=2)
        self.assertIn("cannot mix", str(e.exception))

    def test_explicit_video_model_must_match_semantics(self):
        self.assertEqual(route_video(explicit=I2V, first_frame="a.png")[0], I2V)
        self.assertEqual(route_video(explicit=R2V, ref_count=3)[0], R2V)
        with self.assertRaises(MediaError) as e:
            route_video(explicit=R2V, first_frame="a.png")  # user intent says reference, input says start
        self.assertIn("must agree", str(e.exception))

    def test_ratio_is_supported_for_t2v_and_r2v(self):
        self.assertEqual(route_video(ratio="9:16")[0], T2V)
        self.assertEqual(route_video(ref_count=2, ratio="16:9")[0], R2V)

    def test_ten_references_require_wan3(self):
        self.assertEqual(route_video(ref_count=10)[0], WAN3)


class SizeValidation(unittest.TestCase):
    def test_qwen_rejects_tiers(self):
        with self.assertRaises(MediaError):
            validate_image_size(QWEN, "2K", False, False)

    def test_qwen_accepts_square_and_extreme_aspect(self):
        self.assertEqual(validate_image_size(QWEN, "1024*1024", False, False), "1024*1024")
        validate_image_size(QWEN, "512*4096", False, False)  # 8:1 boundary, area in range

    def test_qwen_rejects_beyond_max_area(self):
        with self.assertRaises(MediaError):
            validate_image_size(QWEN, "2560*2560", False, False)

    def test_wan_pro_4k_text_to_image_only(self):
        self.assertEqual(validate_image_size(WAN_PRO, "4K", False, False), "4K")
        with self.assertRaises(MediaError):
            validate_image_size(WAN_PRO, "4K", True, False)
        with self.assertRaises(MediaError):
            validate_image_size(WAN, "4K", False, False)

    def test_wan_pixel_area_caps(self):
        validate_image_size(WAN, "1024*1024", False, False)
        with self.assertRaises(MediaError):
            validate_image_size(WAN, "3000*3000", False, False)  # >2K area
        with self.assertRaises(MediaError):
            validate_image_size(WAN_PRO, "5000*5000", False, False)  # >4K area


class BodyShapes(unittest.TestCase):
    def test_image_content_order_is_refs_then_text(self):
        body = build_image_request(QWEN, "p", [], None, 1, None, None, False, False, None, None,
                                   extend_mode="off", thinking="off", quality="draft")
        self.assertEqual(body["model"], QWEN)
        content = body["input"]["messages"][0]["content"]
        self.assertEqual(content, [{"text": "p"}])
        self.assertIs(body["parameters"]["watermark"], False)
        self.assertIs(body["parameters"]["prompt_extend"], False)

    def test_video_media_types_encode_semantic_roles(self):
        with self.assertRaises(MediaError):
            build_video_request(I2V, "p", None, [], "720P", 5, None, None, False)
        # (r2v body building needs an accessible image; covered by live smoke test)
        body = build_video_request(T2V, "p", None, [], "720P", 5, "9:16", 42, False)
        self.assertNotIn("media", body["input"])
        self.assertEqual(body["parameters"]["ratio"], "9:16")
        self.assertEqual(body["parameters"]["seed"], 42)

    def test_duration_bounds(self):
        with self.assertRaises(MediaError):
            build_video_request(T2V, "p", None, [], "720P", 20, None, None, False)

    def test_dry_run_redaction_never_leaks_data_urls(self):
        from media_gen import _redact
        shrunk = _redact({"url": "data:image/png;base64," + "A" * 500})
        self.assertIn("<b64 omitted>", shrunk["url"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
