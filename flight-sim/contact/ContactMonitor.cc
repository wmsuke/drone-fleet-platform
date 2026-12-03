// Gazebo contact evidence from every physics step, including clear intervals.
#include <chrono>
#include <vector>

#include <gz/msgs/contacts.pb.h>
#include <gz/plugin/Register.hh>
#include <gz/sim/EntityComponentManager.hh>
#include <gz/sim/System.hh>
#include <gz/sim/components/Collision.hh>
#include <gz/sim/components/ContactSensorData.hh>
#include <gz/sim/components/ParentEntity.hh>
#include <gz/transport/Node.hh>

namespace fleet
{
class ContactMonitor final : public gz::sim::System,
                             public gz::sim::ISystemConfigure,
                             public gz::sim::ISystemPreUpdate,
                             public gz::sim::ISystemPostUpdate
{
  public: void Configure(const gz::sim::Entity &entity,
      const std::shared_ptr<const sdf::Element> &,
      gz::sim::EntityComponentManager &, gz::sim::EventManager &) override
  {
    this->model = entity;
    this->publisher = this->node.Advertise<gz::msgs::Contacts>("/fleet_x3_contacts");
  }

  public: void PreUpdate(const gz::sim::UpdateInfo &,
      gz::sim::EntityComponentManager &ecm) override
  {
    if (!this->collisions.empty())
      return;
    ecm.Each<gz::sim::components::Collision>(
      [&](const gz::sim::Entity &entity, const auto *)
      {
        auto ancestor = entity;
        while (auto parent = ecm.Component<gz::sim::components::ParentEntity>(ancestor))
        {
          ancestor = parent->Data();
          if (ancestor == this->model)
          {
            if (!ecm.Component<gz::sim::components::ContactSensorData>(entity))
              ecm.CreateComponent(entity, gz::sim::components::ContactSensorData());
            this->collisions.push_back(entity);
            break;
          }
        }
        return true;
      });
  }

  public: void PostUpdate(const gz::sim::UpdateInfo &info,
      const gz::sim::EntityComponentManager &ecm) override
  {
    if (info.paused || this->collisions.empty())
      return;
    if (info.simTime < this->lastPublished)
    {
      this->lastPublished = info.simTime;
      this->window.Clear();
    }
    for (auto entity : this->collisions)
    {
      const auto *data = ecm.Component<gz::sim::components::ContactSensorData>(entity);
      if (!data)
        return;
      if (data->Data().contact_size() && this->window.contact_size() == 0)
        this->window.add_contact()->CopyFrom(data->Data().contact(0));
    }
    if (info.simTime - this->lastPublished < std::chrono::milliseconds(20))
      return;
    auto ns = std::chrono::duration_cast<std::chrono::nanoseconds>(info.simTime).count();
    auto *stamp = this->window.mutable_header()->mutable_stamp();
    stamp->set_sec(ns / 1000000000);
    stamp->set_nsec(ns % 1000000000);
    this->publisher.Publish(this->window);
    this->window.Clear();
    this->lastPublished = info.simTime;
  }

  private: gz::sim::Entity model{gz::sim::kNullEntity};
  private: std::vector<gz::sim::Entity> collisions;
  private: gz::transport::Node node;
  private: gz::transport::Node::Publisher publisher;
  private: gz::msgs::Contacts window;
  private: std::chrono::steady_clock::duration lastPublished{};
};
}
GZ_ADD_PLUGIN(fleet::ContactMonitor, gz::sim::System,
              gz::sim::ISystemConfigure, gz::sim::ISystemPreUpdate,
              gz::sim::ISystemPostUpdate)
