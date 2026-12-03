"""Regression coverage for fixed X3 frames and malformed source observations."""

import math
import unittest
from action_adapter import world_to_body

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
