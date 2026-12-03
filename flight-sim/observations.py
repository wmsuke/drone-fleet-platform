"""Normalize observations from the pinned X3 world for the Fleet ROS Bridge."""

import math
import re

from nav_msgs.msg import Odometry
from sensor_msgs.msg import BatteryState
from rclpy.duration import Duration
from rclpy.qos import QoSProfile, ReliabilityPolicy


def fleet_namespace(device_id):
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", device_id):
        raise ValueError("invalid Fleet device ID")
    return "/fleet/d_" + device_id.encode("ascii").hex()


def stamp_ns(stamp):
    return stamp.sec * 1_000_000_000 + stamp.nanosec


def normalize_odometry(message, namespace):
    # The pinned 3D plugin publishes world pose and model-body twist with
    # identity offsets. base_link here is the model origin, not a ground projection.
    if (message.header.frame_id, message.child_frame_id) != ("x3/odom", "x3/base_footprint"):
        return None
    stamp = message.header.stamp
    if stamp.sec < 0 or not 0 <= stamp.nanosec < 1_000_000_000:
        return None
    for vector in (message.pose.pose.position, message.twist.twist.linear,
                   message.twist.twist.angular):
        if not all(math.isfinite(value) for value in (vector.x, vector.y, vector.z)):
            return None
    orientation = message.pose.pose.orientation
    if not math.isclose(math.hypot(orientation.x, orientation.y, orientation.z, orientation.w),
                        1.0, abs_tol=1e-6):
        return None
    observation = Odometry()
    observation.header.stamp = stamp
    observation.header.frame_id = namespace[1:] + "/map"
    observation.child_frame_id = namespace[1:] + "/base_link"
    observation.pose = message.pose
    observation.twist = message.twist
    return observation


def normalize_battery(message, namespace):
    stamp = message.header.stamp
    if stamp.sec < 0 or not 0 <= stamp.nanosec < 1_000_000_000:
        return None
    observation = BatteryState()
    observation.header.stamp = stamp
    observation.header.frame_id = namespace[1:] + "/base_link"
    # With fix_issue_225 the pinned Gazebo plugin emits SoC in percent.
    # ros_gz 1.0.25 copies the numeric field verbatim.
    fraction = message.percentage / 100
    observation.present = (
        math.isfinite(message.capacity) and message.capacity > 0
        and math.isfinite(fraction) and 0 <= fraction <= 1
        and math.isfinite(message.charge) and 0 <= message.charge <= message.capacity
        and math.isclose(message.charge / message.capacity, fraction, abs_tol=1e-4)
    )
    for field in ("voltage", "current", "charge", "capacity"):
        setattr(observation, field, getattr(message, field) if observation.present else math.nan)
    observation.percentage = fraction if observation.present else math.nan
    observation.temperature = math.nan  # Gazeboの電池モデルには温度観測がない。
    observation.design_capacity = math.nan
    observation.power_supply_status = message.power_supply_status
    return observation


def publisher(node, namespace, topic="odometry", message_type=Odometry):
    # DB照合には同じsource stampのodometryをBridgeでも受信する必要がある。
    reliability = (ReliabilityPolicy.RELIABLE if topic == "odometry"
                   else ReliabilityPolicy.BEST_EFFORT)
    qos = QoSProfile(depth=32 if topic == "odometry" else 5, reliability=reliability,
                     deadline=Duration(seconds=2))
    return node.create_publisher(message_type, namespace + "/" + topic, qos)
