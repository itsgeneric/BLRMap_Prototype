"""
Every detour must pay for itself (routing/corridor.py): the reported "left the highway, wandered, came back" problem and
the cases where inner roads must still be used. Hand-built maps, distances in metres.

    python -m unittest tests.test_corridor -v
"""
import random
import unittest
from unittest import mock

from routing.corridor import (
    remove_unjustified_detours, section_length_m, section_time_s, shared_anchors, without_loops,
)
from routing.graph_qa import RoadIndex
from routing.smart import detour_budget_m, plan_smart
from routing.snapping import plan_route
from tests.test_astar_admissibility import FakeBlacklist
from tests.test_smart_routing import PENALTIES, classes_used, road_map, snaps, trip
from tests.test_turn_routing import manager_for

# A long trunk road along y=0. Between x=1000 and x=3000 an inner-road way leaves it, zig-zags, and comes back.
HIGHWAY = [(x, 0) for x in range(0, 4001, 500)]
ZIGZAG = [(1000, 0), (1000, -120), (1500, -120), (1500, -260), (2200, -260), (2200, -90), (2600, -90), (3000, -90), (3000, 0)]


def highway_map(inner=ZIGZAG):
    G, ids = road_map([(HIGHWAY, 'trunk', {}), (inner, 'residential', {})])
    return G, ids


def ride(G, **kwargs):
    return trip(G, (100, 4), (3900, 4), **kwargs)


def jam_on_highway(ids):
    return {ids[(x, 0)] for x in (1500, 2000, 2500)}


class ReportedProblemTests(unittest.TestCase):

    def test_without_the_section_check_the_route_leaves_the_highway_and_comes_back(self):
        G, _ = highway_map()
        index = RoadIndex.from_graph(G)
        plan = plan_route(G, manager_for(G), 'dynamic', snaps(G, index, (100, 4)), snaps(G, index, (3900, 4)),
                          penalties=PENALTIES, blacklist=FakeBlacklist({}))
        self.assertIn('residential', classes_used(G, plan), 'this is the reported problem')
        self.assertLessEqual(plan['distance_m'], detour_budget_m(3800), 'and the whole-trip budget allows it')

    def test_now_it_stays_on_the_highway(self):
        G, _ = highway_map()
        plan = ride(G)
        self.assertEqual(classes_used(G, plan), {'trunk'})
        self.assertAlmostEqual(plan['distance_m'], 3800, delta=3)
        self.assertEqual(plan['detours_removed'], 1)

    def test_the_whole_answer_is_rebuilt_for_the_new_route(self):
        G, _ = highway_map()
        plan = ride(G)
        self.assertEqual([m['type'] for m in plan['maneuvers']], ['depart', 'arrive'])
        self.assertTrue(all(abs(lat - plan['coords'][0][0]) < 1e-4 for lat, _ in plan['coords']), 'a straight line')
        self.assertEqual(len(plan['ridden_edges']), len(plan['nodes']) + 1)
        self.assertLess(plan['duration_s'], 600)


class InnerRoadsStillUsedTests(unittest.TestCase):

    def test_a_jammed_highway_is_left_for_the_inner_roads(self):
        G, ids = highway_map(inner=[(1000, 0), (1000, -80), (3000, -80), (3000, 0)])
        plan = ride(G, congested_nodes=jam_on_highway(ids))
        self.assertIn('residential', classes_used(G, plan))
        self.assertEqual(plan['detours_removed'], 0)

    def test_the_same_inner_road_is_not_taken_when_the_highway_flows(self):
        G, _ = highway_map(inner=[(1000, 0), (1000, -80), (3000, -80), (3000, 0)])
        self.assertEqual(classes_used(G, ride(G)), {'trunk'})

    def test_an_inner_shortcut_that_saves_time_is_kept(self):
        # the highway bows far north between x=1000 and x=3000; the inner road goes straight
        G, _ = road_map([
            ([(0, 0), (1000, 0), (1000, 900), (3000, 900), (3000, 0), (4000, 0)], 'trunk', {}),
            ([(1000, 0), (2000, 0), (3000, 0)], 'residential', {}),
        ])
        plan = ride(G)
        self.assertIn('residential', classes_used(G, plan))
        self.assertAlmostEqual(plan['distance_m'], 3800, delta=3)

    def test_an_inner_road_about_as_quick_as_a_main_road_is_still_preferred(self):
        G, _ = road_map([
            ([(0, 0), (1000, 0), (2000, 0), (3000, 0), (4000, 0)], 'secondary', {}),
            ([(1000, 0), (1000, -40), (3000, -40), (3000, 0)], 'tertiary', {}),
        ])
        self.assertIn('tertiary', classes_used(G, ride(G)))

    def test_the_limit_is_strict_for_a_highway_and_lenient_for_other_roads(self):
        # the same slightly slower inner road beside two kinds of main road
        for main, expected in (('trunk', 'trunk'), ('primary', 'residential')):
            G, _ = road_map([
                ([(0, 0), (1000, 0), (2000, 0), (3000, 0), (4000, 0)], main, {}),
                ([(1000, 0), (1000, -60), (3000, -60), (3000, 0)], 'residential', {}),
            ])
            self.assertIn(expected, classes_used(G, ride(G)), main)
            self.assertEqual('residential' in classes_used(G, ride(G)), main == 'primary', main)

    def test_a_reported_flood_still_forces_the_way_round(self):
        G, ids = highway_map()
        flooded = {n: 50.0 for n in jam_on_highway(ids)}
        plan = ride(G, incident_nodes=flooded)
        self.assertIn('residential', classes_used(G, plan))


class SectionToolTests(unittest.TestCase):

    def test_only_the_bad_section_is_replaced_the_good_one_stays(self):
        G, ids = road_map([
            (HIGHWAY, 'secondary', {}),
            ([(500, 0), (500, 700), (1500, 700), (1500, 0)], 'residential', {}),     # pointless: far longer
            ([(2500, 0), (2500, -30), (3500, -30), (3500, 0)], 'tertiary', {}),      # almost the same
        ])
        highway = [ids[(x, 0)] for x in range(0, 4001, 500)]
        wander = [ids[p] for p in [(0, 0), (500, 0), (500, 700), (1500, 700), (1500, 0), (2000, 0), (2500, 0),
                                   (2500, -30), (3500, -30), (3500, 0), (4000, 0)]]
        nodes, replaced = remove_unjustified_detours(G, wander, highway)
        self.assertEqual(replaced, 1)
        self.assertNotIn(ids[(500, 700)], nodes)
        self.assertIn(ids[(2500, -30)], nodes)

    def test_a_replacement_may_not_break_the_distance_limit(self):
        G, ids = road_map([
            ([(0, 0), (0, 900), (1000, 900), (1000, 0)], 'trunk', {}),             # quicker but much longer
            ([(0, 0), (500, 0), (1000, 0)], 'living_street', {}),
        ])
        inner = [ids[(0, 0)], ids[(500, 0)], ids[(1000, 0)]]
        around = [ids[p] for p in [(0, 0), (0, 900), (1000, 900), (1000, 0)]]
        with mock.patch('routing.corridor.HIGHWAY_EXTRA_TIME_S', -1000):           # force the time test to want it
            self.assertEqual(remove_unjustified_detours(G, inner, around, max_length_m=1300), (inner, 0))
            self.assertEqual(remove_unjustified_detours(G, inner, around)[1], 1)

    def test_time_counts_speed_turns_and_jams(self):
        G, ids = highway_map()
        straight = [ids[(x, 0)] for x in (500, 1000, 1500, 2000)]
        free = section_time_s(G, straight)
        self.assertAlmostEqual(free, 1500 / (28.2 / 3.6), delta=1)
        self.assertAlmostEqual(section_time_s(G, straight, congested_nodes=set(straight)), 2 * free, delta=1)
        turning = section_time_s(G, [ids[(1000, 0)], ids[(1000, -120)]], before=ids[(500, 0)])
        self.assertAlmostEqual(turning - 120 / (16.3 / 3.6), 5.0, delta=0.5)

    def test_anchors_and_loop_removal(self):
        self.assertEqual(shared_anchors([1, 2, 9, 4, 5], [1, 7, 4, 2, 5]), [(0, 0), (1, 3), (4, 4)])
        self.assertEqual(without_loops([1, 2, 3, 4, 2, 5]), [1, 2, 5])
        self.assertEqual(without_loops([1, 2, 3]), [1, 2, 3])

    def test_nothing_changes_when_the_routes_share_nothing(self):
        G, ids = highway_map()
        nodes = [ids[(0, 0)], ids[(500, 0)]]
        self.assertEqual(remove_unjustified_detours(G, nodes, [ids[(3500, 0)], ids[(4000, 0)]]), (nodes, 0))


class PropertyTests(unittest.TestCase):

    def test_on_random_maps_routes_stay_within_budget_connected_and_loop_free(self):
        classes = ['trunk', 'primary', 'secondary', 'tertiary', 'residential', 'residential', 'living_street']
        total_replaced = 0
        for seed in range(30):
            rng = random.Random(seed)
            roads = []
            for i in range(6):
                for j in range(6):
                    if i < 5:
                        roads.append(([(i * 300, j * 300), ((i + 1) * 300, j * 300)], rng.choice(classes), {}))
                    if j < 5:
                        roads.append(([(i * 300, j * 300), (i * 300, (j + 1) * 300)], rng.choice(classes), {}))
            G, ids = road_map(roads)
            jams = set(rng.sample(list(ids.values()), 6))
            plan = trip(G, (60, 0), (1440, 1500), congested_nodes=jams)
            total_replaced += plan['detours_removed']
            nodes = plan['nodes']
            self.assertEqual(len(nodes), len(set(nodes)), f'seed {seed}: loop')
            self.assertTrue(all(b in G[a] for a, b in zip(nodes, nodes[1:])), f'seed {seed}: gap')
            self.assertLessEqual(plan['distance_m'], detour_budget_m(plan['direct_distance_m']) + 1e-6, f'seed {seed}')
            self.assertAlmostEqual(plan['distance_m'], section_length_m(G, nodes), delta=700, msg=f'seed {seed}')
        self.assertGreater(total_replaced, 0)


if __name__ == '__main__':
    unittest.main()
