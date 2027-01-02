packer {
  required_version = ">= 1.14.3"
  required_plugins {
    amazon = {
      source  = "github.com/hashicorp/amazon"
      version = "= 1.8.4"
    }
  }
}

variable "region" { type = string }
variable "source_ami" { type = string }
variable "subnet_id" { type = string }
variable "security_group_id" { type = string }
variable "ssh_interface" {
  type    = string
  default = "private_ip"
  validation {
    condition     = contains(["private_ip", "public_ip"], var.ssh_interface)
    error_message = "SSH interface must be private_ip or public_ip."
  }
}
variable "associate_public_ip_address" {
  type    = bool
  default = false
}
variable "kms_key_id" { type = string }
variable "release_name" { type = string }
variable "bundle_directory" { type = string }
variable "root_device" {
  type    = string
  default = "/dev/sda1"
}
variable "instance_type" {
  type    = string
  default = "c7i-flex.large"
}

source "amazon-ebs" "runner" {
  region                       = var.region
  source_ami                   = var.source_ami
  instance_type                = var.instance_type
  ami_name                     = "forge-firecracker-${var.release_name}"
  subnet_id                    = var.subnet_id
  security_group_id            = var.security_group_id
  associate_public_ip_address  = var.associate_public_ip_address
  ssh_interface                = var.ssh_interface
  ssh_username                 = "ubuntu"
  ssh_disable_agent_forwarding = true
  encrypt_boot                 = true
  kms_key_id                   = var.kms_key_id
  imds_support                 = "v2.0"

  metadata_options {
    http_endpoint               = "enabled"
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
  }

  launch_block_device_mappings {
    device_name           = var.root_device
    volume_type           = "gp3"
    volume_size           = 40
    delete_on_termination = true
    encrypted             = true
    kms_key_id            = var.kms_key_id
  }

  tags = {
    Application = "forge-firecracker"
    Release     = var.release_name
  }
}

build {
  sources = ["source.amazon-ebs.runner"]

  provisioner "shell" {
    inline = ["install -d -m 0700 /tmp/forge-ami-bundle"]
  }

  provisioner "file" {
    source      = "${var.bundle_directory}/"
    destination = "/tmp/forge-ami-bundle/"
  }

  provisioner "shell" {
    inline = ["sudo /bin/bash /tmp/forge-ami-bundle/provision.sh /tmp/forge-ami-bundle"]
  }

  post-processor "manifest" {
    output = "forge-runner-ami.json"
  }
}
