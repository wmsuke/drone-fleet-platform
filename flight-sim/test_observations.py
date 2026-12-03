"""Regression coverage for fixed X3 frames and malformed source observations."""

import math
import json
import time
import unittest
import uuid
from types import SimpleNamespace
from unittest.mock import Mock
from action_adapter import FlightState, world_to_body
from evidence import Evidence, utc_text
from fleet_bridge_interfaces.action import ReturnHome
from fleet_reference.nodes import ReferenceAdapter, utc
from rclpy.action import GoalResponse

from geometry_msgs.msg import Quaternion
from nav_msgs.msg import Odometry
from observations import fleet_namespace, normalize_battery, normalize_odometry
from sensor_msgs.msg import BatteryState


def x3_observation():
    message = Odometry()
    message.header.frame_id = "x3/odom"
    message.child_frame_id = "x3/base_footprint"
    message.header.stamp.sec = 3
    message.header.stamp.nanosec = 4
    message.pose.pose.position.z = -0.25
    message.pose.pose.orientation.z = math.sqrt(0.5)
    message.pose.pose.orientation.w = math.sqrt(0.5)
    message.twist.twist.linear.x = 0.4
    return message


class ObservationTests(unittest.TestCase):
    def test_evidence_counts_missing_slots_and_contact_windows(self):
        state = SimpleNamespace(clock_ns=1_000_000_000, frame="fleet/test/map",
                                config=SimpleNamespace(digest="a" * 64),
                                active=None, last_terminal=None, armed=True,
                                battery_percentage=0.8, battery_at=time.monotonic(),
                                vehicle=SimpleNamespace(status="HOLD"), check=lambda: None)
        publisher = Mock()
        evidence = Evidence(state, "world", publisher)
        sample = x3_observation()
        sample.header.stamp.sec = 2
        sample.header.stamp.nanosec = 0
        evidence.observe(sample, utc_text())
        evidence.observe(sample, utc_text())
        for i in range(1, 51):
            if i != 2:
                evidence.contact(2_000_000_000 + i * 20_000_000, i == 20)
        evidence.flush(3_100_000_000)
        batch = json.loads(publisher.publish.call_args.args[0].data)["batch"]
        self.assertEqual(batch["fromSequence"], 20)
        self.assertEqual(batch["missingSamples"], 9)
        self.assertEqual(batch["contactCoverage"], "CONTACT")
        self.assertEqual(batch["contactThroughNs"], 3_000_000_000)
        self.assertEqual(batch["samples"][0]["contact"], "UNKNOWN")

    def test_x3_rejects_unavailable_sensors_contact_reset_and_heartbeat_loss(self):
        orientation = Quaternion(w=1.0)
        state = FlightState("gazebo-x3", [0, 0, 1], orientation, "a" * 64)
        state.vehicle.position = [0, 0, 1]
        state.odometry = x3_observation()
        now = time.monotonic()
        state.last_sample = state.clock_at = state.contact_at = now
        state.heartbeat_at = now
        state.owner = "test-owner"
        adapter = SimpleNamespace(state=state)

        def reject(reason, server_id=None):
            request = ReturnHome.Goal()
            goal = uuid.uuid4()
            request.goal_id.uuid = list(goal.bytes)
            request.command_id = str(uuid.uuid4())
            request.device_id = state.config.device_id
            request.owner_id = state.owner
            request.server_instance_id = server_id or state.server_id
            request.expected_configuration_id = state.config.digest
            request.home_id = state.home_id
            request.frame_id = state.frame
            request.expires_at = utc()
            request.expires_at.sec += 30
            request.result_deadline.sec = request.expires_at.sec + 90
            self.assertEqual(ReferenceAdapter.goal(adapter, request), GoalResponse.REJECT)
            self.assertEqual(state.rejections[goal.bytes], reason)
            self.assertIsNone(state.active)

        reject("SENSOR_STALE")
        state.battery_at = now
        state.battery_percentage = 0.1
        reject("LOW_BATTERY")
        state.battery_percentage = 0.8
        self.assertIsNone(state.check())
        state.contact_detected = True
        reject("POLICY_REJECTED")
        state.contact_detected = False
        state.heartbeat_at = 0
        reject("BRIDGE_WATCHDOG")
        original = state.server_id
        state.invalidate_generation("CLOCK_RESET")
        self.assertNotEqual(original, state.server_id)
        reject("CONFIGURATION_MISMATCH", server_id=original)
        reject("POLICY_REJECTED")

    def test_world_pose_and_body_velocity_keep_their_axes(self):
        source = x3_observation()
        namespace = fleet_namespace("gazebo-x3")
        result = normalize_odometry(source, namespace)
        self.assertEqual(result.header.frame_id, namespace[1:] + "/map")
        self.assertEqual(result.child_frame_id, namespace[1:] + "/base_link")
        self.assertEqual(result.header.stamp, source.header.stamp)
        self.assertEqual(result.pose.pose.position.z, -0.25)
        self.assertEqual(result.pose.pose.orientation, source.pose.pose.orientation)
        self.assertEqual(result.twist.twist.linear.x, 0.4)
        self.assertEqual(result.twist.twist.linear.y, 0.0)

    def test_rejects_incompatible_frames_and_malformed_values(self):
        for field, attribute, bad_value in [
            ("header", "frame_id", "wrong/odom"),
            ("child", "child_frame_id", "wrong/base_link"),
            ("position", "z", math.nan),
            ("linear", "x", math.inf),
            ("angular", "z", -math.inf),
            ("stamp", "sec", -1),
            ("stamp", "nanosec", 1_000_000_000),
        ]:
            with self.subTest(field=field, attribute=attribute):
                message = x3_observation()
                fields = {
                    "header": message.header,
                    "child": message,
                    "position": message.pose.pose.position,
                    "linear": message.twist.twist.linear,
                    "angular": message.twist.twist.angular,
                    "stamp": message.header.stamp,
                }
                setattr(fields[field], attribute, bad_value)
                self.assertIsNone(normalize_odometry(message, fleet_namespace("gazebo-x3")))

    def test_rejects_invalid_orientation(self):
        for value in (0.0, 0.5, math.nan, math.inf):
            with self.subTest(value=value):
                message = x3_observation()
                message.pose.pose.orientation.z = 0.0
                message.pose.pose.orientation.w = value
                self.assertIsNone(normalize_odometry(message, fleet_namespace("gazebo-x3")))


class FlightFrameTests(unittest.TestCase):
    def test_world_vector_is_rotated_into_body_axes(self):
        q = Quaternion(z=math.sqrt(0.5), w=math.sqrt(0.5))
        x, y, z = world_to_body((1.0, 0.0, 0.25), q)
        self.assertAlmostEqual(x, 0.0)
        self.assertAlmostEqual(y, -1.0)
        self.assertAlmostEqual(z, 0.25)


class BatteryTests(unittest.TestCase):
    def test_percentage_requires_consistent_charge_and_capacity(self):
        source = BatteryState()
        source.header.stamp.sec = 3
        source.capacity = 1.0
        source.charge = 0.8
        source.percentage = 80.0
        namespace = fleet_namespace("gazebo-x3")
        observation = normalize_battery(source, namespace)
        self.assertTrue(observation.present)
        self.assertAlmostEqual(observation.percentage, 0.8)
        self.assertEqual(observation.header.stamp, source.header.stamp)
        self.assertTrue(math.isnan(observation.temperature))
        for invalid in (0.8, math.nan, -0.1, 110.0):
            with self.subTest(percentage=invalid):
                source.percentage = invalid
                observation = normalize_battery(source, namespace)
                self.assertFalse(observation.present)
                self.assertTrue(math.isnan(observation.percentage))


if __name__ == "__main__":
    unittest.main()
