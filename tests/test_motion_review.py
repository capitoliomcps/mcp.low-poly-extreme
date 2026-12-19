from types import SimpleNamespace

import server
from timeline_guides import locomotion_cues


def test_consecutive_discontinuities_and_reverse_touchdown():
    pair = SimpleNamespace(at=1, captured_seconds=[1, 1.5, 1, 1.5, 1.5, 1],
                           track=SimpleNamespace(tick_hz=960, events=[
                               dict(id="a", tick=240, kind="touchdown", foot="R")]))
    results = list(locomotion_cues(pair, range(1, 7), 16, [{"first":1, "last":4, "rate":None}]))
    assert [j for j, _ in results] == [5]
    assert "in reverse" in results[0][1] and "right foot" in results[0][1]


def test_cut_fails_for_physical_peak_between_clean_mesh_frames():
    review = dict(coverage="substeps", episode_count=1, episodes=[
        dict(id="a", part="footL", peak_m=.004, screen_frames=[4,5])])
    pair = dict(actors=["a"], samples=8, peak_force_n=0, max_penetration_m=0,
                floor_m=[0], locomotion=True, motion_review=review)
    report = server.contact_summary(dict(contacts=[], near_misses=[], body_interaction=pair), 0)
    assert not report["ok"]
    assert review["preview"] == dict(tool="preview_low_poly_scene", mode="regions", frames=[4,5])
    assert "4.000 mm" in " ".join(report["summary"])


def test_dynamic_step_slip_points_to_preview_without_changing_contact_verdict():
    review = dict(coverage="substeps", episodes=[], running_sequences=[
        dict(id="a", step_slip=[dict(foot="R", measured_steps=3,
                                     max_step=dict(distance_m=.039, screen_frames=[81, 82]))])])
    pair = dict(actors=["a"], samples=81, peak_force_n=0, max_penetration_m=0,
                floor_m=[0], locomotion=True, motion_review=review)
    report = server.contact_summary(dict(contacts=[], near_misses=[], body_interaction=pair), 0)
    assert report["ok"]
    text = " ".join(report["summary"])
    assert "pé direito" in text and "39.00 mm" in text and "81 e 82" in text
    assert "preview" not in review


def test_step_crossing_and_peak_have_distinct_preview_frames():
    marker = dict(screen_frames=[8, 9], since_landing_ms=92.5)
    step = dict(distance_m=.034, screen_frames=[5, 6], first_over_30mm=marker)
    review = dict(coverage="substeps", episodes=[], running_sequences=[
        dict(id="a", step_slip=[dict(foot="L", measured_steps=2, max_step=step)])])
    pair = dict(actors=["a"], samples=12, peak_force_n=0, max_penetration_m=0,
                floor_m=[0], locomotion=True, motion_review=review)
    report = server.contact_summary(dict(contacts=[], near_misses=[], body_interaction=pair), 0)
    text = " ".join(report["summary"])
    assert report["ok"] and "Pico de velocidade entre os quadros 5 e 6" in text
    assert "30 mm entre os quadros 8 e 9" in text and "92.5 ms" in text


def test_after_release_is_a_subset_and_needs_measured_contacts():
    tail = dict(measured_ticks=0, distance_m=0, screen_frames=[10, 11])
    step = dict(distance_m=.025, screen_frames=[12, 13], after_release=tail)
    review = dict(coverage="substeps", episodes=[], running_sequences=[
        dict(id="a", step_slip=[dict(foot="L", measured_steps=1, max_step=step)])])
    pair = dict(actors=["a"], samples=20, peak_force_n=0, max_penetration_m=0,
                floor_m=[0], locomotion=True, motion_review=review)

    def describe():
        report = server.contact_summary(dict(contacts=[], near_misses=[], body_interaction=pair), 0)
        assert report["ok"]
        return " ".join(report["summary"])

    assert "soltura" not in describe()
    tail.update(measured_ticks=2, distance_m=.013)
    text = describe()
    assert "10 e 11" in text and "12 e 13" in text and "13.00 mm" in text and "25.00 mm" in text
    assert "translação" not in text
    tail.update(projection=dict(translation_m=-.004, rotation_m=.017))
    text = describe()
    assert "-4.00 mm" in text and "+17.00 mm" in text and "compensação" in text
    assert "eixo vertical" not in text
    tail.update(rotation_axes=dict(vertical_m=.019, horizontal_m=-.002))
    text = describe()
    assert "eixo vertical" in text and "+19.00 mm" in text and "-2.00 mm" in text
    assert "maior valor em módulo" not in text
    tail.update(vertical_peak=dict(projection_m_s=-1.45, slip_speed_m_s=.17))
    assert "maior valor em módulo" not in describe()
    tail["vertical_peak"]["screen_frames"] = [11, 12]
    text = describe()
    assert "11 e 12" in text and "-1.45 m/s" in text and "0.17 m/s" in text
    assert "Nos primeiros" not in text
    tail["first_10ms"] = dict(duration_ms=10.41667, measured_ticks=1, distance_m=.002, vertical_m=-.001)
    text = describe()
    assert "Nos primeiros 10.42 ms" in text and "2.00 mm" in text and "-1.00 mm" in text
