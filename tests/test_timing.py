"""
Choosing the route by TIME (routing/timing.py), Google's time for our route (against a fake Google: no network, nothing
paid) and the API using both.

    python -m unittest tests.test_timing -v
"""
import asyncio
import random
import unittest
from unittest import mock
from unittest.mock import AsyncMock

from fastapi.testclient import TestClient

import api_server
import services.external_api as external_api
from core.config import FASTER_MAX_EXTRA_M, FASTER_MAX_LENGTH_RATIO, MIN_TIME_SAVING_S
from routing.algorithms import haversine_m
from routing.graph_manager import graph_manager
from routing.graph_qa import RoadIndex
from routing.timing import (
    allowed_on_estimates, choose, distinct, required_saving_s, time_options, traffic_factor, via_points,
)
from tests.test_graph_qa import at
from tests.test_smart_routing import two_ways


def option(km, minutes):
    return {'distance_m': km * 1000, 'time_s': minutes * 60}


class ChooseByTimeTests(unittest.TestCase):

    def test_a_longer_route_that_saves_nothing_is_never_taken_whatever_the_road_weights_said(self):
        self.assertEqual(choose([option(8.9, 24), option(8.4, 24)]), 1)       # the reported complaint
        self.assertEqual(choose([option(8.9, 25), option(8.4, 24)]), 1)

    def test_a_longer_route_needs_a_real_saving(self):
        self.assertEqual(choose([option(8.4, 24), option(8.9, 23.5)]), 0, '30 s is not worth 500 m')
        self.assertEqual(choose([option(8.4, 24), option(8.9, 21)]), 1, '3 minutes is')

    def test_every_extra_kilometre_raises_the_price(self):
        self.assertEqual(required_saving_s(0, 600), MIN_TIME_SAVING_S)
        self.assertEqual(required_saving_s(4000, 600), 180)
        self.assertEqual(choose([option(10, 30), option(12.5, 28.5)]), 0)     # 90 s for 2.5 km: no (needs 112 s)
        self.assertEqual(choose([option(10, 30), option(12.5, 27.5)]), 1)     # 150 s: yes

    def test_on_a_long_trip_the_saving_must_also_be_a_real_share_of_it(self):
        self.assertEqual(required_saving_s(0, 3600), 108)
        self.assertEqual(choose([option(20, 60), option(20.2, 58.5)]), 0)

    def test_a_very_long_way_round_is_refused_whatever_time_it_claims(self):
        self.assertEqual(choose([option(10, 40), option(14, 10)]), 0)

    def test_the_shorter_route_wins_a_tie_and_a_faster_shorter_route_always_wins(self):
        self.assertEqual(choose([option(9, 20), option(8, 20)]), 1)
        self.assertEqual(choose([option(9, 25), option(8, 20)]), 1)

    def test_one_option_and_no_option(self):
        self.assertEqual(choose([option(5, 10)]), 0)
        with self.assertRaises(ValueError):
            choose([])

    def test_property_the_choice_is_never_slower_than_the_shortest_and_pays_for_every_extra_metre(self):
        rng = random.Random(1)
        for case in range(3000):
            options = [option(rng.uniform(5, 9), rng.uniform(10, 40)) for _ in range(rng.randint(1, 4))]
            chosen = options[choose(options)]
            shortest = min(options, key=lambda o: (o['distance_m'], o['time_s']))
            if chosen is shortest:
                continue
            saving = shortest['time_s'] - chosen['time_s']
            extra = chosen['distance_m'] - shortest['distance_m']
            self.assertGreaterEqual(saving, required_saving_s(extra, shortest['time_s']) - 1e-6, f'case {case}')
            self.assertLessEqual(chosen['distance_m'], max(shortest['distance_m'] * FASTER_MAX_LENGTH_RATIO,
                                                           shortest['distance_m'] + FASTER_MAX_EXTRA_M) + 1e-6)


class ClockTests(unittest.TestCase):

    def test_google_times_compete_only_with_google_times(self):
        competing, times, source = time_options([500, 520, 530], [900, None, 800])
        self.assertEqual((competing, source), ([0, 2], 'google_traffic'))
        self.assertEqual(times, {0: 900.0, 2: 800.0})

    def test_one_measurement_among_several_is_not_used_for_comparing(self):
        competing, times, source = time_options([500, 520], [900, None], factor=1.5)
        self.assertEqual((competing, source), ([0, 1], 'estimate_traffic_adjusted'))
        self.assertEqual(times, {0: 750.0, 1: 780.0})

    def test_a_single_measured_candidate_shows_googles_time(self):
        self.assertEqual(time_options([500], [900])[2], 'google_traffic')

    def test_without_any_google_information_it_is_a_plain_estimate(self):
        self.assertEqual(time_options([500, 600], [None, None])[2], 'estimate')

    def test_traffic_factor_is_bounded_and_neutral_without_data(self):
        self.assertEqual(traffic_factor(None, 600), 1.0)
        self.assertEqual(traffic_factor(600, 0), 1.0)
        self.assertAlmostEqual(traffic_factor(900, 600), 1.5)
        self.assertEqual(traffic_factor(60000, 600), 2.0)
        self.assertEqual(traffic_factor(1, 600), 0.5)


class ExpresswayNeedsProofTests(unittest.TestCase):

    def test_a_route_adding_expressway_cannot_win_on_our_estimate_alone(self):
        self.assertEqual(allowed_on_estimates([0, 9000, 0]), [0, 2])

    def test_a_short_bit_more_or_the_same_expressway_as_the_inner_route_is_fine(self):
        self.assertEqual(allowed_on_estimates([0, 400]), [0, 1])
        self.assertEqual(allowed_on_estimates([6000, 6200, 0]), [0, 1, 2])


LINE = [list(at(x, 0)) for x in range(0, 10001, 50)]


class ViaPointTests(unittest.TestCase):

    def test_at_most_25_points_evenly_inside_the_route_in_order(self):
        points = via_points(LINE)
        self.assertEqual(len(points), 25)
        along = [haversine_m(*LINE[0], *p) for p in points]
        self.assertEqual(along, sorted(along))
        self.assertGreater(along[0], 100)
        self.assertLess(along[-1], 9900)
        gaps = [b - a for a, b in zip(along, along[1:])]
        self.assertLess(max(gaps) - min(gaps), 5)

    def test_short_and_degenerate_routes(self):
        self.assertEqual(len(via_points(LINE[:22])), 5)                      # 1.05 km: about one every 200 m
        self.assertEqual(via_points(LINE[:2]), [])
        self.assertEqual(via_points([LINE[0]] * 5), [])


class DistinctTests(unittest.TestCase):

    def test_near_duplicates_are_measured_once(self):
        a = {'nodes': list(range(30)), 'distance_m': 3000}
        b = {'nodes': list(range(30)), 'distance_m': 3000}
        c = {'nodes': [0, 100, 101, 29], 'distance_m': 3200}
        self.assertEqual([name for name, _ in distinct([('a', a), ('b', b), ('c', c)])], ['a', 'c'])


class GoogleEtaTests(unittest.TestCase):

    @staticmethod
    def client(status=200, body=None, error=None):
        class Response:
            status_code = status
            text = 'refused'

            def json(self):
                return body
        fake = mock.Mock()
        fake.post = AsyncMock(side_effect=error, return_value=Response())
        return fake

    def eta(self, client, distance=10000, key='test-key'):
        with mock.patch.object(external_api, 'ROUTES_KEY', key), mock.patch('builtins.print'):
            return asyncio.run(external_api.fetch_route_eta(client, LINE, distance))

    def test_google_is_asked_to_follow_our_route_for_a_two_wheeler_with_live_traffic(self):
        client = self.client(body={'routes': [{'duration': '1234s', 'distanceMeters': 10100}]})
        self.assertEqual(self.eta(client), 1234.0)
        body = client.post.await_args.kwargs['json']
        self.assertEqual((body['travelMode'], body['routingPreference']), ('TWO_WHEELER', 'TRAFFIC_AWARE'))
        self.assertEqual(len(body['intermediates']), 25)
        self.assertTrue(all(point['via'] for point in body['intermediates']))
        self.assertEqual(body['origin']['location']['latLng']['latitude'], LINE[0][0])
        self.assertEqual(client.post.await_args.kwargs['headers']['X-Goog-FieldMask'], 'routes.duration,routes.distanceMeters')

    def test_a_time_for_a_different_ride_is_rejected(self):
        for google_m in (11500, 8500):
            self.assertIsNone(self.eta(self.client(body={'routes': [{'duration': '900s', 'distanceMeters': google_m}]})))

    def test_every_google_problem_gives_none(self):
        self.assertIsNone(self.eta(self.client(status=403)))
        self.assertIsNone(self.eta(self.client(body={})))
        self.assertIsNone(self.eta(self.client(body={'routes': [{'distanceMeters': 10000}]})))
        self.assertIsNone(self.eta(self.client(error=OSError('offline'))))
        client = self.client()
        self.assertIsNone(self.eta(client, key=None))
        client.post.assert_not_awaited()


class ApiTimingTests(unittest.TestCase):
    """two_ways(150): the inner-road way is 150 m longer than the 1000 m main road."""

    @classmethod
    def setUpClass(cls):
        G, _ = two_ways(150)
        for _, _, data in G.edges(data=True):
            data.setdefault('name', 'Road')
        cls._saved = (graph_manager.G, graph_manager.major_nodes, graph_manager.surface_penalties,
                      dict(api_server._road_index_state), dict(api_server._landmark_state))
        graph_manager.G, graph_manager.major_nodes, graph_manager.surface_penalties = G, set(), {}
        api_server._road_index_state.update(index=RoadIndex.from_graph(G), building=False, error=None)
        api_server._landmark_state.update(lm=None, time_lm=None, building=False, error=None)
        cls.client = TestClient(api_server.app)

    @classmethod
    def tearDownClass(cls):
        graph_manager.G, graph_manager.major_nodes, graph_manager.surface_penalties, roads, landmarks = cls._saved
        api_server._road_index_state.clear()
        api_server._road_index_state.update(roads)
        api_server._landmark_state.clear()
        api_server._landmark_state.update(landmarks)

    def setUp(self):
        self.main_road_s, self.inner_road_s = 300.0, 300.0

        async def google(client, coords, distance_m):
            return self.inner_road_s if distance_m > 1230 else self.main_road_s

        self.eta = AsyncMock(side_effect=google)
        self.traffic = AsyncMock(return_value=(420.0, []))
        self.verify = AsyncMock(return_value=([], 'checked'))
        for p in (mock.patch.object(api_server, 'fetch_route_eta', self.eta),
                  mock.patch.object(api_server, 'fetch_traffic_data', self.traffic),
                  mock.patch.object(api_server, 'fetch_arrival_path', AsyncMock(return_value=None)),
                  mock.patch.object(api_server, 'snap_and_verify_route', self.verify),
                  mock.patch.object(api_server, 'ENABLE_GOOGLE_ETA', True),
                  mock.patch.object(api_server, 'RIDER_TIME_FACTOR', 1.0),
                  mock.patch.object(api_server.db, 'create_journey_from_route', AsyncMock(return_value=None)),
                  mock.patch.object(api_server.db, 'get_active_incident_penalties', AsyncMock(return_value={}))):
            p.start()
            self.addCleanup(p.stop)

    def ask(self, endpoint='/dynamic-route'):
        a, b = at(-80, 0), at(1080, 0)
        body = self.client.get(endpoint, params={'from_lat': a[0], 'from_lng': a[1], 'to_lat': b[0], 'to_lng': b[1]}).json()
        self.assertEqual(body['status'], 'success', body)
        return body

    def test_equal_times_the_shorter_road_is_ridden_although_the_weights_prefer_the_longer_one(self):
        body = self.ask()
        self.assertAlmostEqual(body['distance_km'], 1.16, delta=0.01)
        self.assertNotEqual(body['route_choice'], 'inner_roads')
        self.assertEqual(body['preference_level'], 0.0)

    def test_the_longer_inner_road_is_ridden_when_google_says_it_saves_time(self):
        self.inner_road_s = 200.0
        body = self.ask()
        self.assertAlmostEqual(body['distance_km'], 1.31, delta=0.01)
        self.assertEqual((body['route_choice'], body['duration_s'], body['time_source']), ('inner_roads', 200.0, 'google_traffic'))

    def test_the_answer_shows_googles_own_time_and_what_was_compared(self):
        body = self.ask()
        self.assertEqual(body['google_route_duration_s'], 420.0)
        self.assertEqual(body['duration_s'], 300.0)
        chosen = [o for o in body['options_compared'] if o['chosen']]
        self.assertEqual(len(chosen), 1)
        self.assertEqual(chosen[0]['minutes'], 5.0)
        self.assertEqual(len(body['options_compared']), 2, 'identical candidates are merged')
        self.assertEqual(self.eta.await_count, 2, 'and paid for once each')

    def test_when_google_cannot_time_our_routes_the_answer_is_an_estimate_adjusted_to_traffic(self):
        self.eta.side_effect = None
        self.eta.return_value = None
        body = self.ask()
        self.assertEqual(body['time_source'], 'estimate_traffic_adjusted')
        self.assertGreater(body['duration_s'], 0)

    def test_with_no_google_traffic_either_it_is_a_plain_estimate(self):
        self.eta.side_effect = None
        self.eta.return_value = None
        self.traffic.return_value = (None, [])
        body = self.ask()
        self.assertEqual(body['time_source'], 'estimate')
        self.assertIsNone(body['google_route_duration_s'])

    def test_an_expressway_is_taken_only_when_google_timed_it_for_a_two_wheeler(self):
        self.inner_road_s, self.main_road_s = 600.0, 200.0                # Google: the expressway is far quicker
        expressway = lambda plan: 0.0 if plan['distance_m'] > 1230 else 1000.0
        with mock.patch.object(api_server, '_expressway_m', expressway):
            body = self.ask()
            self.assertEqual((body['time_source'], body['distance_km'] < 1.2), ('google_traffic', True))
            self.eta.side_effect = None                                   # Google cannot time it
            self.eta.return_value = None
            body = self.ask()
        self.assertEqual(body['route_choice'], 'inner_roads')
        self.assertEqual([o['name'] for o in body['options_compared']], ['inner_roads'])

    def test_rider_time_shortens_every_time_shown_by_the_same_factor(self):
        self.inner_road_s = 200.0
        plain = self.ask()
        with mock.patch.object(api_server, 'RIDER_TIME_FACTOR', 0.8):
            rider = self.ask()
            shortest = self.ask('/route')
        self.assertEqual((plain['time_factor'], rider['time_factor']), (1.0, 0.8))
        self.assertEqual(rider['duration_s'], 160.0)
        self.assertEqual(rider['google_route_duration_s'], 336.0, "Google's route is scaled too: a fair comparison")
        for before, after in zip(plain['options_compared'], rider['options_compared']):
            self.assertAlmostEqual(after['minutes'], before['minutes'] * 0.8, delta=0.06)
        self.assertEqual(shortest['duration_s'], 240.0)

    def test_rider_time_never_changes_which_route_is_ridden(self):
        for inner_road_s in (300.0, 239.0, 241.0, 200.0):          # around the saving a longer route must make
            self.inner_road_s = inner_road_s
            plain = self.ask()
            with mock.patch.object(api_server, 'RIDER_TIME_FACTOR', 0.5):
                rider = self.ask()
            self.assertEqual((rider['route_choice'], rider['path']), (plain['route_choice'], plain['path']), inner_road_s)

    def test_rider_time_applies_to_estimates_and_leaves_a_missing_google_time_missing(self):
        self.eta.side_effect = None
        self.eta.return_value = None
        self.traffic.return_value = (None, [])
        plain = self.ask()
        with mock.patch.object(api_server, 'RIDER_TIME_FACTOR', 0.8):
            rider = self.ask()
        self.assertAlmostEqual(rider['duration_s'], plain['duration_s'] * 0.8, delta=0.1)
        self.assertIsNone(rider['google_route_duration_s'])

    def test_disabled_means_no_paid_calls(self):
        with mock.patch.object(api_server, 'ENABLE_GOOGLE_ETA', False):
            self.ask()
            self.ask('/route')
        self.eta.assert_not_awaited()

    def test_shortest_mode_is_timed_by_google_too_so_fastest_mode_compares_like_with_like(self):
        body = self.ask('/route')
        self.assertEqual((body['time_source'], body['duration_s']), ('google_traffic', 300.0))
        self.assertEqual(self.eta.await_count, 1)

    def test_road_check_rounds_do_not_pay_twice_for_the_same_line(self):
        rounds = []

        async def flaky(edges, graph):
            rounds.append(1)
            return ([('no', 'road')], 'checked') if len(rounds) == 1 else ([], 'checked')

        with mock.patch.object(api_server, 'snap_and_verify_route', flaky):
            self.ask()
        self.assertEqual(len(rounds), 2)
        self.assertEqual(self.eta.await_count, 2, 'the second round planned the same lines')


if __name__ == '__main__':
    unittest.main()
