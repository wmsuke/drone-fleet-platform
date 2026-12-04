"""閉じたGazebo環境でROS経由の飛行と起動期限を検証する。"""

import argparse
import hashlib
import json
import math
import os
import signal
import subprocess
import time
import uuid
import xml.etree.ElementTree as ET
from decimal import Decimal
from pathlib import Path

from geometry_msgs.msg import Twist
from nav_msgs.msg import Odometry
from observations import fleet_namespace, normalize_battery, normalize_odometry, stamp_ns
from observations import publisher as fleet_publisher
from sensor_msgs.msg import BatteryState
import rclpy
from rclpy.qos import qos_profile_sensor_data
from rosgraph_msgs.msg import Clock
from ros_gz_interfaces.msg import Contacts
from std_msgs.msg import String

from evidence import Evidence, utc_text


root = Path('/tmp/flight-probe')
parser = argparse.ArgumentParser()
parser.add_argument('--expect-ready-timeout', action='store_true')
parser.add_argument('--fleet-device')
parser.add_argument('--serve', action='store_true')
parser.add_argument('--with-battery', action='store_true')
args = parser.parse_args()
if args.serve and not args.with_battery:
    parser.error('--serve requires --with-battery')
if args.with_battery and not args.fleet_device:
    parser.error('--with-battery requires --fleet-device')
world = root / ('action.sdf' if args.serve else 'battery.sdf' if args.with_battery else 'probe.sdf')
seed = 42
physics_step = Decimal(ET.parse(world).findtext("./world/physics/max_step_size"))
latest_contact = None
contact_at = 0.0
contact_topic = '/fleet_x3_contacts'
battery_topic = '/model/x3/battery/fleet_battery/state'
battery_samples = []
fleet_frame = fleet_namespace(args.fleet_device) if args.fleet_device else None
fleet_output = None
flight_state = None
flight_adapter = None
evidence = None
executor = None
latest_odometry = None
latest_battery = None
output = Path('/tmp/flight-results')
output.mkdir()
run_id = str(uuid.uuid4())
os.environ['GZ_PARTITION'] = run_id
os.environ['GZ_SIM_RESOURCE_PATH'] = str(root)
os.environ['ROS_DOMAIN_ID'] = '43'
os.environ['ROS_AUTOMATIC_DISCOVERY_RANGE'] = 'LOCALHOST'
os.environ['ROS_STATIC_PEERS'] = ''
processes = []
logs = []
samples = []
clocks = []
result = {
    'status': 'FAILED', 'batteryEnabled': args.with_battery, 'worldInstanceId': run_id, 'clockEpoch': 0,
    'scenario': 'return-home' if args.serve else 'missing-odometry' if args.expect_ready_timeout else 'ascent-hover',
    'packagesSha256': hashlib.sha256(Path('/opt/flight/packages.tsv').read_bytes()).hexdigest(),
    'worldSha256': hashlib.sha256(world.read_bytes()).hexdigest(),
    'seed': seed, 'world': 'multicopter', 'spawnPositionM': [0, 0, 1],
    'nominalHomeM': [0, 0, 1], 'physicsStepS': float(physics_step),
}
node = None


def launch(name, args):
    log = (output / (name + '.log')).open('w')
    logs.append(log)
    process = subprocess.Popen(args, stdout=log, stderr=log, start_new_session=True)
    processes.append(process)
    return process


def invalidate_generation(reason):
    if flight_state.armed:
        evidence.seal()
    flight_state.invalidate_generation(reason)


def odometry(message):
    global latest_odometry
    latest_odometry = message
    if fleet_output is not None:
        observation = normalize_odometry(message, fleet_frame)
        if observation is None and flight_state is not None:
            with flight_state.lock:
                invalidate_generation("ODOMETRY_INVALID")
        if observation is not None:
            if flight_state is not None:
                with flight_state.lock:
                    state = flight_state
                    stamp = stamp_ns(observation.header.stamp)
                    if state.odometry and stamp <= stamp_ns(state.odometry.header.stamp):
                        if stamp < stamp_ns(state.odometry.header.stamp):
                            invalidate_generation("ODOMETRY_CLOCK_RESET")
                        return
                    previous = stamp_ns(state.odometry.header.stamp) if state.odometry else 0
                    previous_received = state.last_sample
                    state.odometry = observation
                    p, v = observation.pose.pose.position, observation.twist.twist.linear
                    state.vehicle.position = [p.x, p.y, p.z]
                    state.vehicle.velocity = [v.x, v.y, v.z]
                    state.last_sample = time.monotonic()
                    state.observe_motion(stamp, previous, state.last_sample, previous_received)
                    evidence.observe(observation, utc_text())
            fleet_output.publish(observation)
    p, v = message.pose.pose.position, message.twist.twist.linear
    samples.append({'receivedMonotonic': time.monotonic(),
                    'stamp': message.header.stamp.sec + message.header.stamp.nanosec / 1e9,
                    'frame': message.header.frame_id,
                    'childFrame': message.child_frame_id,
                    'position': [p.x, p.y, p.z],
                    'speed': math.sqrt(v.x**2 + v.y**2 + v.z**2)})


def spin(seconds, command=None):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if any(p.poll() is not None for p in processes):
            raise RuntimeError('simulation or bridge exited')
        if command is not None:
            publisher.publish(command)
        rclpy.spin_once(node, timeout_sec=0.05)


def spin_sim(seconds, command):
    start = clocks[-1]
    deadline = time.monotonic() + 30
    while clocks[-1] - start < seconds:
        if time.monotonic() >= deadline:
            raise TimeoutError('simulation clock progression')
        spin(0.1, command)


try:
    launch('gazebo', ['gz', 'sim', '-s', '-r', '-v', '3', '--seed', str(seed), str(world)])
    launch('bridge', [
        'ros2', 'run', 'ros_gz_bridge', 'parameter_bridge',
        '/model/x3/odometry@nav_msgs/msg/Odometry[gz.msgs.Odometry',
        '/clock@rosgraph_msgs/msg/Clock[gz.msgs.Clock',
        *([contact_topic + '@ros_gz_interfaces/msg/Contacts[gz.msgs.Contacts']
          if args.serve else []),
        *([battery_topic + '@sensor_msgs/msg/BatteryState[gz.msgs.BatteryState']
          if args.with_battery else []),
        '/X3/gazebo/command/twist@geometry_msgs/msg/Twist]gz.msgs.Twist',
    ])
    rclpy.init()
    node = rclpy.create_node('flight_sim_smoke')
    if fleet_frame is not None:
        fleet_output = fleet_publisher(node, fleet_frame)

    if args.with_battery:
        battery_output = fleet_publisher(node, fleet_frame, "battery", BatteryState)

        def battery(message):
            global latest_battery
            observation = normalize_battery(message, fleet_frame)
            if observation is not None:
                battery_output.publish(observation)
                if observation.present:
                    latest_battery = observation
                    if flight_state is None:
                        battery_samples.append(observation.percentage)
                if flight_state is not None:
                    with flight_state.lock:
                        stamp = stamp_ns(observation.header.stamp)
                        if stamp > flight_state.battery_stamp:
                            flight_state.battery_stamp = stamp
                            flight_state.battery_percentage = observation.percentage
                            flight_state.battery_at = time.monotonic()

        node.create_subscription(BatteryState, battery_topic, battery, qos_profile_sensor_data)

    odom_topic = '/missing/odometry' if args.expect_ready_timeout else '/model/x3/odometry'
    node.create_subscription(Odometry, odom_topic, odometry,
                             qos_profile_sensor_data)
    if args.serve:
        def observe_contact(message):
            global latest_contact, contact_at
            stamp = stamp_ns(message.header.stamp)
            previous = stamp_ns(latest_contact.header.stamp) if latest_contact is not None else 0
            if flight_state is not None:
                with flight_state.lock:
                    if stamp > previous:
                        evidence.contact(stamp, bool(message.contacts))
                        flight_state.contact_at = time.monotonic()
                    if stamp - previous != 20_000_000:
                        invalidate_generation("CONTACT_SOURCE_GAP")
                    elif flight_state.contact_at - contact_at > 0.2:
                        flight_state.arrival_start = flight_state.hold_start = None
                    if message.contacts:
                        flight_state.contact_detected = True
            if stamp > previous:
                latest_contact, contact_at = message, time.monotonic()
        node.create_subscription(Contacts, contact_topic, observe_contact, 10)

    def on_clock(message):
        clock = message.clock.sec + message.clock.nanosec / 1e9
        if flight_state is None:
            clocks.append(clock)
        else:
            with flight_state.lock:
                clock_ns = stamp_ns(message.clock)
                if not 0 <= clock_ns - flight_state.clock_ns <= 30_000_000_000:
                    invalidate_generation("CLOCK_RESET")
                if clock_ns > flight_state.clock_ns:
                    flight_state.clock_ns = clock_ns
                    flight_state.clock_at = time.monotonic()
                    if flight_state.server_id == run_id:
                        evidence.flush(clock_ns)
    node.create_subscription(Clock, '/clock', on_clock, qos_profile_sensor_data)
    publisher = node.create_publisher(Twist, '/X3/gazebo/command/twist', 10)
    deadline = time.monotonic() + (8 if args.expect_ready_timeout else 30)
    while (not samples or len(clocks) < 2 or clocks[-1] <= clocks[0]
           or not publisher.get_subscription_count()
           or (fleet_output is not None and not fleet_output.get_subscription_count())):
        if time.monotonic() >= deadline:
            raise TimeoutError('READY_TIMEOUT')
        spin(0.1)
    hover = Twist()
    spin_sim(3, hover)
    if args.serve and samples[-1]['position'][2] < 0.65:
        # DDS discovery can let the model descend before the first hover command.
        # Register home only after an observed hover inside the operating region.
        climb = Twist()
        climb.linear.z = 0.3
        spin_sim(2, climb)
        spin_sim(3, hover)
    before = samples[-1]
    home_orientation = latest_odometry.pose.pose.orientation
    up = Twist()
    up.linear.z = 0.3
    spin_sim(3, up)
    spin_sim(4, hover)
    after = samples[-1]
    rise = after['position'][2] - before['position'][2]
    assert rise > 0.3, ('no physical ascent', rise)
    assert after['speed'] < 0.15, ('no settled hover', after)
    assert after['stamp'] > before['stamp'] > 0
    assert clocks[-1] > clocks[0]
    if args.with_battery:
        assert battery_samples and max(battery_samples) > min(battery_samples)
        result['batteryRange'] = [min(battery_samples), max(battery_samples)]
    result.update(status='PASSED', before=before, after=after, riseM=rise,
                  odometrySamples=len(samples), clockSamples=len(clocks),
                  simTimeRange=[clocks[0], clocks[-1]])
    if args.serve:
        from action_adapter import FlightAdapter, FlightState, identity
        from rclpy.executors import MultiThreadedExecutor

        home = before["position"]
        assert 0.5 <= home[2] <= 3.0
        assert after["position"][2] - home[2] >= 0.5
        state = FlightState(args.fleet_device, home, home_orientation, result["worldSha256"])
        state.server_id = run_id
        manifest = identity(state, {
            "packages": result["packagesSha256"], "world": result["worldSha256"],
            "modelArchive": hashlib.sha256((root / "x3.zip").read_bytes()).hexdigest(),
            "physicsStepUs": int(physics_step * 1_000_000), "seed": seed,
            "scenario": result["scenario"], "clockEpoch": result["clockEpoch"],
        })
        assert latest_contact is not None and not latest_contact.contacts
        state.contact_at = contact_at
        state.clock_ns, state.clock_at = round(clocks[-1] * 1e9), time.monotonic()
        state.odometry = normalize_odometry(latest_odometry, fleet_frame)
        state.vehicle.position = after["position"]
        state.last_sample = time.monotonic()
        state.battery_percentage = latest_battery.percentage
        state.battery_stamp = stamp_ns(latest_battery.header.stamp)
        state.battery_at = time.monotonic()
        evidence = Evidence(state, run_id, node.create_publisher(
            String, fleet_frame + "/simulation_evidence", 20))
        flight_state = state
        flight_adapter = FlightAdapter(state, publisher, manifest)
        executor = MultiThreadedExecutor(num_threads=4)
        executor.add_node(node)
        executor.add_node(flight_adapter)
        print(json.dumps({"event": "FLIGHT_ADAPTER_STARTED", "home": home,
                          "serverInstanceId": state.server_id}), flush=True)
        stop_file = output / "stop"
        serve_until = time.monotonic() + 180
        while not stop_file.exists() and time.monotonic() < serve_until:
            if any(process.poll() is not None for process in processes):
                raise RuntimeError("flight process exited")
            executor.spin_once(timeout_sec=0.05)
        if not stop_file.exists():
            raise TimeoutError("FLIGHT_ADAPTER_DEADLINE")
except TimeoutError as error:
    result['reason'] = str(error)
    if (args.expect_ready_timeout and str(error) == 'READY_TIMEOUT'
            and len(clocks) >= 2 and clocks[-1] > clocks[0] and not samples
            and publisher.get_subscription_count()):
        result['status'] = 'EXPECTED_TIMEOUT'
    else:
        raise
except Exception as error:
    result['status'] = 'FAILED'
    result['reason'] = str(error)
    raise
finally:
    if flight_adapter is not None:
        flight_state.stopping = True
        executor.shutdown(timeout_sec=5)
        flight_adapter.destroy_node()
    exits = []
    for process in reversed(processes):
        if process.poll() is None:
            os.killpg(process.pid, signal.SIGINT)
        try:
            exits.append(process.wait(timeout=10))
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            exits.append(process.wait(timeout=5))
            result['status'] = 'FAILED'
    result['childExitCodes'] = exits
    if any(code != 0 for code in exits):
        result['status'] = 'FAILED'
    for log in logs:
        log.close()
    if node is not None:
        node.destroy_node()
    if rclpy.ok():
        rclpy.shutdown()
    (output / 'result.json').write_text(json.dumps(result, indent=2) + '\n')
    (output / 'odometry.json').write_text(json.dumps(samples, indent=2) + '\n')
    print(json.dumps(result, indent=2))

if result['status'] != ('EXPECTED_TIMEOUT' if args.expect_ready_timeout else 'PASSED'):
    raise SystemExit(1)
