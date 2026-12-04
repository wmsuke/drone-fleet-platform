"""Gazebo X3 ReturnHome, restricted to the pinned local simulation."""

import hashlib
import math
from pathlib import Path
import time
import uuid
from types import SimpleNamespace

from builtin_interfaces.msg import Time
from diagnostic_msgs.msg import DiagnosticArray, DiagnosticStatus
from fleet_bridge_interfaces.action import ReturnHome
from fleet_reference.configuration import LIMITS, canonical, digest
from fleet_reference.model import Config
from fleet_reference.nodes import ReferenceAdapter, State, seconds, state_qos, utc
from geometry_msgs.msg import Twist
from observations import stamp_ns
from rclpy.callback_groups import ReentrantCallbackGroup


def world_to_body(vector, orientation):
    """Rotate a world-frame vector by the inverse unit quaternion."""
    x, y, z, w = -orientation.x, -orientation.y, -orientation.z, orientation.w
    a, b, c = vector
    t, u, v = 2 * (y*c - z*b), 2 * (z*a - x*c), 2 * (x*b - y*a)
    return a + w*t + y*v - z*u, b + w*u + z*t - x*v, c + w*v + x*u - y*t


class FlightState(State):
    def __init__(self, device, home, home_orientation, world_sha):
        super().__init__(Config(device))
        self.world_sha = world_sha
        self.vehicle.home = home
        self.home_orientation = home_orientation
        self.arrival_start = None
        self.hold_start = None
        self.vehicle.status = "HOLD"
        self.battery_percentage = math.nan
        self.odometry = None
        self.battery_at = 0.0
        self.battery_stamp = 0
        self.clock_ns = 0
        self.clock_at = 0.0
        self.contact_at = 0.0
        self.contact_detected = False
        self.armed = True  # Set only after the bounded local takeoff fixture.

    def invalidate_generation(self, reason):
        if self.armed:
            self.server_id = str(uuid.uuid4())
            self.armed = False
            self.reason = reason
        self.arrival_start = self.hold_start = None

    def observe_motion(self, stamp, previous, received, previous_received):
        moving = (math.hypot(*self.vehicle.velocity) > 0.05
                  or abs(self.odometry.twist.twist.angular.z) > 0.05)
        gap = (not 0 < stamp - previous <= 200_000_000
               or received - previous_received > 0.2)
        if moving or gap or self.check():
            self.arrival_start = self.hold_start = None
            return
        if self.vehicle.status == "HOLD":
            if self.hold_start is None:
                self.hold_start = stamp
        elif self.vehicle.status == "RETURNING_HOME":
            if self.vehicle.distance > 0.2:
                self.arrival_start = None
            elif self.arrival_start is None:
                self.arrival_start = stamp

    def check(self):
        now = time.monotonic()
        if not self.armed or self.contact_detected:
            return "POLICY_REJECTED"
        if (now - self.last_sample > 0.2 or now - self.battery_at >= 3
                or now - self.clock_at > 0.2 or now - self.contact_at > 0.2 or not self.odometry):
            return "SENSOR_STALE"
        if not 0.5 <= self.vehicle.position[2] <= 3:
            return "POLICY_REJECTED"
        return super().check()

    def pose(self, stamp):
        pose = super().pose(stamp)
        if self.odometry:
            pose.pose.orientation = self.odometry.pose.pose.orientation
        return pose


class FlightAdapter(ReferenceAdapter):
    def __init__(self, state, command_publisher, manifest):
        self.manifest = manifest
        super().__init__(state)
        self.command_publisher = command_publisher
        self.previous_world = (0.0, 0.0, 0.0)
        self.previous_drive = time.monotonic()
        self.diagnostic = self.create_publisher(DiagnosticArray, "diagnostics", state_qos(10))
        self.create_timer(0.1, self.drive, callback_group=ReentrantCallbackGroup())
        self.create_timer(1.0, self.publish_diagnostics)

    def get_configuration(self, request, response):
        s = self.state
        response.valid = request.device_id == s.config.device_id
        if not response.valid:
            return response
        definition = {
            "profileId": "gazebo-x3-return-home", "version": "1.2.0", "model": "gazebo_x3",
            "mode": "SIM_VELOCITY_CONTROL",
            "operations": [{"command": "RETURN_HOME",
                            "actionType": "fleet_bridge_interfaces/action/ReturnHome",
                            "actionName": "return_home"}],
            "frames": {"position": "map", "velocity": "base_link", "convention": "ENU",
                       "positionUnit": "m", "velocityUnit": "m/s", "angularUnit": "rad/s"},
            "requiredSensors": ["battery", "odometry", "runtime_state"],
            "homeDefinition": "SIM_HOVER_REGISTERED_POSE", "limits": LIMITS,
            "resultCacheMs": 900000,
        }
        def policy(name):
            return {"status": "KNOWN", "id": name, "version": "1.0.0",
                    "digest": digest(LIMITS), "definition": LIMITS}
        response.configuration_json = canonical({
            "deviceId": s.config.device_id, "namespace": self.get_namespace(),
            "serverInstanceId": s.server_id, "adapterConfigurationId": s.config.digest,
            "homeId": s.home_id, "profile": {"definition": definition, "digest": digest(definition)},
            "adapter": {"status": "KNOWN", "id": "gazebo-x3", "version": "1.1.0",
                        "releaseDigest": self.manifest["adapter"]},
            "runtime": self.manifest["runtime"],
            "simulation": self.manifest["simulation"],
            "operatingPolicy": policy("gazebo-x3-operation"),
            "safetyConfig": policy("gazebo-x3-safety"),
            "ai": {"status": "NOT_APPLICABLE", "reason": "NOT_USED"},
        })
        return response

    def snapshot(self):
        with self.state.lock:
            snapshot = super().snapshot()
            s = self.state
            sec, nanosec = divmod(s.clock_ns, 1_000_000_000)
            snapshot.header.stamp = Time(sec=sec, nanosec=nanosec)
            snapshot.home_pose.header.stamp = snapshot.header.stamp
            snapshot.home_pose.pose.orientation = s.home_orientation
            if (not s.armed or s.contact_detected or time.monotonic() - s.contact_at > 0.2
                    or (s.last_terminal and s.vehicle.status == "HOLD"
                        and (s.hold_start is None or s.odometry is None
                             or stamp_ns(s.odometry.header.stamp) - s.hold_start < 1e9))):
                snapshot.flight_status = "UNKNOWN"
                snapshot.ready = False
            return snapshot

    def publish_diagnostics(self):
        s = self.state
        with s.lock:
            if s.odometry is None:
                return
            message = DiagnosticArray()
            message.header = s.odometry.header
            status = DiagnosticStatus()
            status.name = "gazebo_x3"
            status.hardware_id = s.config.device_id
            failure = s.check()
            status.level = DiagnosticStatus.WARN if failure else DiagnosticStatus.OK
            status.message = failure or s.vehicle.status
            message.status = [status]
            self.diagnostic.publish(message)

    def drive(self):
        s = self.state
        with s.lock:
            command = Twist()
            now = time.monotonic()
            delta = min(now - self.previous_drive, 0.1)
            self.previous_drive = now
            if s.active and s.vehicle.status == "RETURNING_HOME" and not s.check():
                position_error = [a - b for a, b in zip(s.vehicle.home, s.vehicle.position)]
                gain = min(1.0, 0.5 / max(math.hypot(*position_error), 0.001))
                requested = [component * gain for component in position_error]
                change = [a - b for a, b in zip(requested, self.previous_world)]
                scale = min(1.0, delta / max(math.hypot(*change), 1e-6))
                vector = tuple(a + b * scale for a, b in zip(self.previous_world, change))
                self.previous_world = vector
                command.linear.x, command.linear.y, command.linear.z = world_to_body(
                    vector, s.odometry.pose.pose.orientation)
            else:
                self.previous_world = (0.0, 0.0, 0.0)
            self.command_publisher.publish(command)

    def finish(self, handle, status, reason, started, stable):
        s = self.state
        with s.lock:
            s.vehicle.status = "HOLD" if s.armed else "UNKNOWN"
            s.hold_start = s.arrival_start = None
            self.command_publisher.publish(Twist())
            s.reason = reason
            s.last_terminal, s.active = s.active, None
            result = ReturnHome.Result()
            result.goal_id = handle.goal_id
            result.server_instance_id = s.server_id
            result.configuration_id = s.config.digest
            result.started = started is not None
            if started is not None:
                result.started_at = started
            result.finished_at = utc()
            result.reason = reason
            stamp = (s.odometry.header.stamp if s.odometry and
                     time.monotonic() - s.last_sample <= 0.2 else Time())
            result.final_pose = s.pose(stamp)
            result.final_velocity = s.velocity(stamp)
            q = s.odometry.pose.pose.orientation
            rotation = SimpleNamespace(x=-q.x, y=-q.y, z=-q.z, w=q.w)
            linear = result.final_velocity.twist.linear
            linear.x, linear.y, linear.z = world_to_body(s.vehicle.velocity, rotation)
            result.home_distance_m = s.vehicle.distance
            result.stable_duration_s = stable
            getattr(handle, status)()
            return result

    def execute(self, handle):
        s = self.state
        request = handle.request
        with s.lock:
            if handle.goal_id != request.goal_id or time.time() >= seconds(request.expires_at):
                return self.finish(handle, "abort", "REJECTED_EXPIRED", None, 0.0)
            # A matching heartbeat for the accepted goal follows the acceptance.
            failure = s.check()
            if failure:
                return self.finish(handle, "abort", failure, None, 0.0)
            s.executions += 1
            started = utc()
            monotonic_start = time.monotonic()
            s.vehicle.status = "RETURNING_HOME"
            s.arrival_start = s.hold_start = None
        while not s.stopping:
            with s.lock:
                if handle.is_cancel_requested:
                    return self.finish(handle, "canceled", "CANCELLED", started, 0.0)
                failure = s.check()
                if failure:
                    return self.finish(handle, "abort", failure, started, 0.0)
                if time.time() >= seconds(request.result_deadline) or time.monotonic() - monotonic_start >= 60:
                    return self.finish(handle, "abort", "RESULT_DEADLINE", started, 0.0)
                stamp = stamp_ns(s.odometry.header.stamp)
                if s.arrival_start is not None and stamp - s.arrival_start >= 1_000_000_000:
                    return self.finish(handle, "succeed", "HOME_REACHED", started,
                                       (stamp - s.arrival_start) / 1e9)
                feedback = ReturnHome.Feedback()
                feedback.goal_id = handle.goal_id
                feedback.server_instance_id = s.server_id
                feedback.configuration_id = s.config.digest
                feedback.started_at = started
                feedback.phase = "RETURNING_HOME"
                feedback.distance_m = s.vehicle.distance
                handle.publish_feedback(feedback)
            time.sleep(0.1)
        return self.finish(handle, "abort", "SERVER_SHUTDOWN", started, 0.0)


def identity(state, runtime_inputs):
    import platform
    adapter_sha = hashlib.sha256(Path(__file__).read_bytes()).hexdigest()
    controller = hashlib.sha256(Path("/opt/flight/smoke.py").read_bytes()).hexdigest()
    evidence = hashlib.sha256(Path("/opt/flight/evidence.py").read_bytes()).hexdigest()
    observations = hashlib.sha256(Path("/opt/flight/observations.py").read_bytes()).hexdigest()
    contact = hashlib.sha256(
        Path("/opt/flight-contact/build/libfleet_contact_monitor.so").read_bytes()
    ).hexdigest()
    simulation = {**runtime_inputs, "adapter": adapter_sha, "controller": controller,
                  "contact": contact, "evidence": evidence, "observations": observations}
    runtime_sha = digest(simulation)
    state.config = SimpleNamespace(device_id=state.config.device_id, scenario="success",
        result_cache_sec=900.0, digest=digest({"runtime": runtime_sha, "homeId": state.home_id,
        "homeMm": [round(v * 1000) for v in state.vehicle.home]}))
    return {"adapter": adapter_sha, "simulation": simulation, "runtime": {
        "status": "KNOWN", "manifestDigest": runtime_sha, "rosDistro": "jazzy",
        "rmw": "rmw_fastrtps_cpp", "python": platform.python_version(),
        "architecture": {"aarch64": "arm64", "x86_64": "amd64"}[platform.machine()],
    }}
