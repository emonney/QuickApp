// ---------------------------------------
// Email: quickapp@ebenmonney.com
// Templates: www.ebenmonney.com/templates
// (c) 2024 www.ebenmonney.com/mit-license
// ---------------------------------------

using Mapster;
using Microsoft.AspNetCore.Identity;
using QuickApp.Core.Models.Account;
using QuickApp.Core.Services.Account;
using QuickApp.Server.ViewModels.Account;

namespace QuickApp.Server.Configuration
{
    // Members with matching names are mapped automatically, in both directions.
    // Only mappings that differ from that need an entry here.
    public class MappingProfile : IRegister
    {
        public void Register(TypeAdapterConfig config)
        {
            config.NewConfig<ApplicationUser, UserVM>()
                .Ignore(dest => dest.Roles!);
            config.NewConfig<UserVM, ApplicationUser>()
                .Ignore(dest => dest.Roles)
                .IgnoreIf((src, dest) => src.Id == null, dest => dest.Id);

            config.NewConfig<ApplicationUser, UserEditVM>()
                .Ignore(dest => dest.Roles!);
            config.NewConfig<UserEditVM, ApplicationUser>()
                .Ignore(dest => dest.Roles)
                .IgnoreIf((src, dest) => src.Id == null, dest => dest.Id);

            config.NewConfig<ApplicationRole, RoleVM>()
                .Map(dest => dest.Permissions, src => src.Claims)
                .Map(dest => dest.UsersCount, src => src.Users.Count);
            config.NewConfig<RoleVM, ApplicationRole>()
                .IgnoreIf((src, dest) => src.Id == null, dest => dest.Id);

            config.NewConfig<IdentityRoleClaim<string>, ClaimVM>()
                .Map(dest => dest.Type, src => src.ClaimType)
                .Map(dest => dest.Value, src => src.ClaimValue);
            config.NewConfig<ClaimVM, IdentityRoleClaim<string>>()
                .Map(dest => dest.ClaimType, src => src.Type)
                .Map(dest => dest.ClaimValue, src => src.Value);

            config.NewConfig<IdentityRoleClaim<string>, PermissionVM>()
                .MapWith(src => ((PermissionVM)ApplicationPermissions.GetPermissionByValue(src.ClaimValue))!);
        }
    }
}
